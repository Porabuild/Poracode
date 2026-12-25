import "@/renderer/testUtils/clientDraftDatabase";
import { flushThreadWindowDraft } from "@/renderer/actions/threadWindowActions";
import {
  isClientDraftAsset,
  readClientDraftAsset,
  listClientSubmissions,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
import * as clientDraftDatabase from "@/renderer/state/composerDrafts/clientDraftDatabase";
import { keyDownAt } from "@/renderer/testUtils/keyboard";
import {
  composerDraftStorage,
  createComposerDraftStorage,
} from "@/renderer/state/composerDraftStorage";
import type { DraftContent } from "@/renderer/state/slices/types";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "@heroui/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type {
  AgentStatus,
  CanonicalContentBlock,
  GitStatusResult,
  Thread,
  WorkflowRun,
} from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/client";
import "@/renderer/components/providers/bootstrap";
import * as skills from "@/renderer/components/skills/useSkills";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  useComposerInputInbox,
  worktreeComposerInboxKey,
} from "@/renderer/state/composerInputInbox";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { initializeAdaptiveLayout, resetAdaptiveLayoutForTest } from "@/renderer/adaptiveLayout";
import { useThreadTodoDockStore } from "@/renderer/state/threadTodoDockStore";
import {
  resetThreadBackgroundTasksDockStore,
  useThreadBackgroundTasksDockStore,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import { useThreadSubAgentDockStore } from "@/renderer/state/threadSubAgentDockStore";
import { useThreadComposerControlStore } from "@/renderer/state/threadComposerControlStore";
import { useThreadLiveWorkflowStore } from "@/renderer/state/threadLiveWorkflowStore";
import { useWorkflowRunStore } from "@/renderer/state/workflowRunStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useThreadFollowUpQueueStore } from "@/renderer/state/threadFollowUpQueueStore";
import {
  __resetThreadHistoryNoticeStoreForTest,
  recordThreadHistoryNoticeRead,
} from "@/renderer/state/remote/historyNoticeStore";
import type { SaveClipboardImage } from "../composer/useAttachments";
import {
  deliverComposerImages,
  useCurrentComposerImageTarget,
} from "../composer/composerImageTargets";
import type { ComposerControl } from "./ThreadComposer";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { ThreadComposerSection } from "./ThreadComposerSection";
import { msg } from "@lingui/core/macro";
import { registerComposerRuntimeRequirement } from "../providers/composerRuntimeRequirement";
import { ImplicitMcpServersContext } from "../composer/implicitMcpServers";
import {
  TurnClientContextSource,
  type TurnClientContextCapture,
} from "../composer/turnClientContext";
import type { ComposerMcpMenuItem } from "../composer/ComposerAddMenu";
import { installRuntimeHistoryRecovery } from "@/renderer/state/runtimeInterestHydration";
import { useRevertedPromptStore } from "./revertedPrompt";
import { PENDING_STEER_VISIBILITY_DELAY_MS } from "./useDelayedPendingSteer";
import type { ThreadErrorDockState } from "./threadErrorState";
import { registerTerminalInputQueue, TerminalInputQueue } from "../terminal/terminalInputQueue";

const bridgeMock = vi.hoisted(() => ({
  windowKind: "main" as "main" | "thread",
  isRemoteSession: vi.fn<() => boolean>(() => false),
  isCompactClientSurface: vi.fn<() => boolean>(() => false),
  saveClipboardImage: vi
    .fn<SaveClipboardImage>()
    .mockResolvedValue("C:\\attachments\\submitted.png"),
  clearPendingSteer: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  interruptThread: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  setPendingSteer: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  queueThreadFollowUp: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  getThreadFollowUpQueue: vi.fn<() => Promise<null>>().mockResolvedValue(null),
  refreshAgentStatuses: vi
    .fn<() => Promise<{ windows: AgentStatus[]; wsl: AgentStatus[] }>>()
    .mockResolvedValue({ windows: [], wsl: [] }),
  getProviderUsage: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
  workflowGetRun: vi
    .fn<() => Promise<{ run: WorkflowRun | null }>>()
    .mockResolvedValue({ run: null }),
}));

const runtimeActions = vi.hoisted(() => ({
  changeThreadConfig: vi.fn<() => void>(),
  resolveThreadServerRequest: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  submitThreadInput: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

const providerSwitchActions = vi.hoisted(() => ({
  switchThreadProviderInPlace: vi.fn<(input: unknown) => Promise<void>>(() => Promise.resolve()),
}));

const loginActions = vi.hoisted(() => ({
  runAgentLoginCommand: vi.fn<
    (input: { onCommandComplete?: (exitCode: number) => void }) => boolean
  >(() => true),
}));

const analytics = vi.hoisted(() => ({
  captureProductEvent: vi.fn<() => void>(),
  captureThreadPromptSubmitted: vi.fn<() => void>(),
}));

const composerAddMenuSpy = vi.hoisted(() => vi.fn<(props: unknown) => void>());
const composerControlsSpy = vi.hoisted(() => vi.fn<(controls: unknown) => void>());

vi.mock("@/renderer/analytics/posthog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/analytics/posthog")>()),
  captureThreadPromptSubmitted: analytics.captureThreadPromptSubmitted,
}));
vi.mock("@/renderer/analytics/productAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/analytics/productAnalytics")>()),
  captureProductEvent: analytics.captureProductEvent,
}));

// Partial mock: `clearThreadPendingSteer` keeps its real implementation so the
// pending-steer cancel path still exercises the (mocked) bridge and its toast.
vi.mock("@/renderer/actions/threadRuntimeActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadRuntimeActions")>()),
  changeThreadConfig: runtimeActions.changeThreadConfig,
  resolveThreadServerRequest: runtimeActions.resolveThreadServerRequest,
  submitThreadInput: runtimeActions.submitThreadInput,
}));

vi.mock("@/renderer/actions/providerSwitchActions", () => ({
  switchThreadProviderInPlace: providerSwitchActions.switchThreadProviderInPlace,
}));

const stageCanvasAreas = vi.hoisted(() =>
  vi.fn<(thread: unknown, images: readonly unknown[]) => Promise<void>>(),
);
vi.mock("@/renderer/actions/canvasAreaActions", () => ({
  stageCanvasAreasInTerminal: stageCanvasAreas,
}));

vi.mock("@/renderer/actions/agentLoginActions", () => ({
  runAgentLoginCommand: loginActions.runAgentLoginCommand,
}));

// Stands in for the lazy voice button: exposes the imperative handle and lets a
// test start dictation and choose when its transcript lands.
const fakeDictation = vi.hoisted(() => ({
  active: false,
  finish: null as null | ((outcome: "committed" | "empty" | "failed") => void),
}));
vi.mock("../composer/ComposerVoiceInput", () => ({
  ComposerVoiceInput: (props: {
    show: boolean;
    mentionRef: { current: { commitVoiceTranscript(text: string): void } | null };
    voiceInputRef?: { current: unknown };
    onDictatingChange?: (dictating: boolean) => void;
  }) => {
    if (!props.show) return null;
    if (props.voiceInputRef) {
      props.voiceInputRef.current = {
        toggle: () => true,
        isDictating: () => fakeDictation.active,
        finishDictation: () =>
          new Promise((resolve) => {
            fakeDictation.finish = (outcome) => {
              if (outcome === "committed") {
                props.mentionRef.current?.commitVoiceTranscript("dictated words");
              }
              fakeDictation.active = false;
              props.onDictatingChange?.(false);
              resolve(outcome);
            };
          }),
      };
    }
    return (
      <button
        type="button"
        onClick={() => {
          fakeDictation.active = true;
          props.onDictatingChange?.(true);
        }}
      >
        start-dictation
      </button>
    );
  },
}));

vi.mock("../composer/ComposerAddMenu", () => ({
  ComposerAddMenu: (props: unknown) => {
    composerAddMenuSpy(props);
    return null;
  },
}));

vi.mock("../../bridge", () => ({
  isRemoteSession: bridgeMock.isRemoteSession,
  isCompactClientSurface: bridgeMock.isCompactClientSurface,
  readBridge: () => ({
    windowKind: bridgeMock.windowKind,
    pickFiles: vi.fn<() => Promise<string[] | undefined>>().mockResolvedValue(undefined),
    saveClipboardImage: bridgeMock.saveClipboardImage,
    clearPendingSteer: bridgeMock.clearPendingSteer,
    interruptThread: bridgeMock.interruptThread,
    setPendingSteer: bridgeMock.setPendingSteer,
    queueThreadFollowUp: bridgeMock.queueThreadFollowUp,
    getThreadFollowUpQueue: bridgeMock.getThreadFollowUpQueue,
    writeTerminal: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    refreshAgentStatuses: bridgeMock.refreshAgentStatuses,
    getProviderUsage: bridgeMock.getProviderUsage,
    workflowGetRun: bridgeMock.workflowGetRun,
  }),
}));

const toastDangerSpy = vi.spyOn(toast, "danger").mockImplementation(() => undefined as never);

vi.mock("./ThreadComposer", () => ({
  resolveComposerControlIcon: () => null,
  ThreadComposer: (props: {
    controls?: Array<{
      kind?: string;
      label?: string;
      currentModel?: string;
      effortValue?: string;
      efforts?: Array<{ id: string; label: string }>;
      openSignal?: number;
    }>;
    fixedContent?: ReactNode;
    attachmentBar?: ReactNode;
    inputContent?: ReactNode;
    leadingControls?: ReactNode | (() => ReactNode);
    collapsedLeadingAction?: ReactNode;
    afterControls?: ReactNode | (() => ReactNode);
    onAttachFiles?: (paths: string[]) => void;
    onImportFiles?: (files: File[]) => void;
    onStop?: () => void;
    stopPending?: boolean;
    onSubmit: () => void;
    submitDisabled?: boolean;
    resume?: { label: string; onPress: () => void };
  }) => {
    composerControlsSpy(props.controls ?? []);
    return (
      <div data-testid="thread-composer">
        {props.fixedContent}
        {props.attachmentBar}
        {props.inputContent}
        {typeof props.leadingControls === "function"
          ? props.leadingControls()
          : props.leadingControls}
        {typeof props.afterControls === "function" ? props.afterControls() : props.afterControls}
        {props.collapsedLeadingAction ? (
          <div className="poracode-composer-collapsed-add">{props.collapsedLeadingAction}</div>
        ) : null}
        <output data-testid="control-kinds">
          {props.controls?.map((control) => control.kind ?? control.label ?? "").join(",") ?? ""}
        </output>
        <output data-testid="crew-open-signal">
          {props.controls?.find((control) => control.kind === "crew")?.openSignal ?? ""}
        </output>
        <output data-testid="effort-options">
          {props.controls
            ?.find((control) => control.kind === "effort-context")
            ?.efforts?.map((option) => option.id)
            .join(",") ?? ""}
        </output>
        <output data-testid="attach-files-enabled">{props.onAttachFiles ? "yes" : "no"}</output>
        {props.onImportFiles ? (
          <button
            type="button"
            onClick={() =>
              props.onImportFiles?.([new File(["dropped"], "dropped.txt", { type: "text/plain" })])
            }
          >
            drop-files
          </button>
        ) : null}
        {props.resume ? (
          <button type="button" onClick={props.resume.onPress}>
            {props.resume.label}
          </button>
        ) : null}
        {props.onStop && props.submitDisabled ? (
          <button
            type="button"
            aria-label="Stop response"
            disabled={props.stopPending}
            onClick={props.onStop}
          >
            stop
          </button>
        ) : null}
        <button
          type="button"
          data-submit-disabled={props.submitDisabled}
          disabled={props.submitDisabled}
          onClick={props.onSubmit}
        >
          send
        </button>
      </div>
    );
  },
}));

const guiThread: Thread = {
  id: "thread-gui-idle",
  projectId: "project-1",
  title: "Codex GUI thread",
  agentKind: "codex",
  config: {
    model: "gpt-5.4",
  },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  sessionRef: {
    providerSessionId: "session-gui",
    discoveredAt: new Date().toISOString(),
  },
  presentationMode: "gui",
  archived: false,
  done: false,
  starred: false,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const secondGuiThread: Thread = {
  ...guiThread,
  id: "thread-gui-second",
  title: "Second Codex GUI thread",
  sessionRef: {
    providerSessionId: "session-gui-second",
    discoveredAt: new Date().toISOString(),
  },
};

const codexGuiStatus: AgentStatus = {
  kind: "codex",
  label: "Codex",
  installed: true,
  authState: "authenticated",
  capabilities: {
    models: [{ id: "gpt-5.4", label: "5.4" }],
    efforts: ["low"],
    modelEfforts: {},
    modes: ["agent"],
    approvalPolicies: [{ id: "on-request", label: "On Request" }],
    sandboxModes: [{ id: "read-only", label: "Read Only" }],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server",
    presentationMode: "gui",
    settingDefs: [],
  },
};

const terminalThread: Thread = {
  ...guiThread,
  id: "thread-terminal-idle",
  agentKind: "claude",
  config: { model: "claude" },
  presentationMode: "terminal",
};

const claudeTerminalStatus: AgentStatus = {
  kind: "claude",
  label: "Claude",
  installed: true,
  authState: "authenticated",
  capabilities: {
    models: [{ id: "claude", label: "Claude" }],
    efforts: [],
    modelEfforts: {},
    modes: ["agent"],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "terminal",
    presentationMode: "terminal",
    settingDefs: [],
  },
};

function typeComposerText(editor: HTMLElement, text: string) {
  const textNode = document.createTextNode(text);
  editor.replaceChildren(textNode);
  const range = document.createRange();
  range.setStart(textNode, text.length);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.input(editor);
}

function pasteImageFile(editor: HTMLElement, file: File) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      files: [file],
      items: [{ type: file.type, getAsFile: () => file }],
      getData: () => "",
    },
  });
  fireEvent(editor, event);
}

function setCompactLayout(compact: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      media: query,
      matches: compact && query === "(max-width: 767px)",
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    })),
  );
  initializeAdaptiveLayout();
}

describe("ThreadComposerSection", () => {
  afterEach(() => {
    resetAdaptiveLayoutForTest();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    composerDraftStorage()?.flush();
    localStorage.clear();
    useSharedSettings.setState({
      collapseTerminalComposer: false,
      followUpBehavior: "steer",
      disabledBuiltInMcpServers: {},
      hiddenModels: {},
    });
    useThreadTodoDockStore.setState({
      defaultCollapsed: false,
      byThreadId: {},
    });
    resetThreadBackgroundTasksDockStore();
    useAppStore.setState({
      threads: [],
      projects: [],
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeBackgroundTasksByThread: {},
      runtimeStructuralVersionByThread: {},
      runtimeRequestsByThread: {},
      runtimeHydrationStatus: {},
      pendingSteerByThreadId: {},
      connectingThreadIds: {},
      pendingComposerFocusThreadId: null,
      threadDraftContents: {},
      provisioningWorktreeThreadIds: {},
      runtimeLaunchConfigByThreadId: {},
      mcpLaunchCustomServerNamesByThreadId: {},
    });
    useGitStore.setState({ statuses: {} });
    useComposerInputInbox.setState({ itemsByComposer: {} });
    useRevertedPromptStore.setState({ byThread: {} });
    useThreadFollowUpQueueStore.setState({ byThread: {} });
    useThreadComposerControlStore.setState({ requestsByThreadId: {}, nextNonce: 0 });
    bridgeMock.queueThreadFollowUp.mockReset().mockResolvedValue(undefined);
    bridgeMock.getThreadFollowUpQueue.mockReset().mockResolvedValue(null);
    bridgeMock.isRemoteSession.mockReturnValue(false);
    bridgeMock.isCompactClientSurface.mockReturnValue(false);
    bridgeMock.clearPendingSteer.mockClear();
    bridgeMock.clearPendingSteer.mockResolvedValue(undefined);
    bridgeMock.refreshAgentStatuses.mockClear();
    loginActions.runAgentLoginCommand.mockClear();
    bridgeMock.interruptThread.mockClear();
    bridgeMock.interruptThread.mockResolvedValue(undefined);
    bridgeMock.setPendingSteer.mockClear();
    bridgeMock.setPendingSteer.mockResolvedValue(undefined);
    analytics.captureProductEvent.mockClear();
    analytics.captureThreadPromptSubmitted.mockClear();
    composerAddMenuSpy.mockClear();
    composerControlsSpy.mockClear();
    runtimeActions.changeThreadConfig.mockClear();
    runtimeActions.resolveThreadServerRequest.mockClear();
    runtimeActions.resolveThreadServerRequest.mockResolvedValue(undefined);
    runtimeActions.submitThreadInput.mockClear();
    runtimeActions.submitThreadInput.mockResolvedValue(undefined);
    toastDangerSpy.mockClear();
  });

  it("hides base-checkout changes while a new worktree is provisioning", () => {
    useAppStore.setState({
      provisioningWorktreeThreadIds: { [guiThread.id]: true },
    });
    useGitStore.setState({
      statuses: {
        "project-1": {
          isRepo: true,
          branch: "main",
          tracking: "origin/main",
          hasRemote: true,
          remoteInfo: null,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 12,
          totalDeletions: 3,
        } as GitStatusResult,
      },
    });

    render(
      composerElement({
        thread: {
          ...guiThread,
          status: "launching",
          sessionRef: undefined,
          worktreeBranch: "poracode/feature",
        },
      }),
    );

    expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
  });

  it("opens the active Crew roster for a Thread info control request", async () => {
    const crew = {
      version: 1 as const,
      crewId: "crew-review",
      name: "Review board",
      policy: "crew-only" as const,
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    };
    const savedCrew = {
      id: "crew-review",
      name: "Review board",
      lead: { agentKind: "codex", model: "gpt-5.5", effort: "high", fast: false },
      roles: crew.roles,
      policy: "crew-only" as const,
      updatedAt: 1,
    };
    const thread = { ...guiThread, config: { ...guiThread.config, crew } };
    useAppStore.setState({
      threads: [thread],
      runtimeLaunchConfigByThreadId: {
        [thread.id]: { ...thread.config, crossagentMcp: true },
      },
    });
    useSharedSettings.setState({ crews: [savedCrew] });
    useThreadComposerControlStore.getState().requestOpenControl(thread.id, "crew");
    renderComposer({ thread });
    await waitFor(() => {
      expect(screen.getByTestId("control-kinds")).toHaveTextContent("crew");
      expect(screen.getByTestId("crew-open-signal")).not.toHaveTextContent("");
    });
  });

  it("hides disabled models from the active Crew lead picker", () => {
    const status: AgentStatus = {
      ...codexGuiStatus,
      capabilities: {
        ...codexGuiStatus.capabilities,
        models: [
          { id: "gpt-5.4", label: "5.4" },
          { id: "gpt-hidden", label: "Hidden" },
        ],
      },
    };
    const crew = {
      version: 1 as const,
      policy: "crew-only" as const,
      roles: [
        {
          id: "sidekick",
          label: "Sidekick",
          selection: { agentKind: "codex", model: "gpt-5.4", effort: "low" },
        },
      ],
    };
    const thread = { ...guiThread, config: { ...guiThread.config, model: "gpt-5.4", crew } };
    useSharedSettings.setState({ hiddenModels: { codex: ["gpt-hidden"] } });
    useAppStore.setState({
      threads: [thread],
      runtimeLaunchConfigByThreadId: {
        [thread.id]: { model: thread.config.model, crossagentMcp: true },
      },
    });
    renderComposer({ thread, agentStatus: status });
    const controls = composerControlsSpy.mock.lastCall?.[0] as ComposerControl[] | undefined;
    const crewControl = controls?.find((control) => control.kind === "crew");
    if (crewControl?.kind !== "crew") throw new Error("Crew control missing");
    expect(
      crewControl.model.leadProviders.flatMap((provider) =>
        provider.capabilities.models.map((model) => model.id),
      ),
    ).toEqual(["gpt-5.4"]);
  });

  it("keeps a hidden current Crew lead selectable with its catalog label", () => {
    const status: AgentStatus = {
      ...codexGuiStatus,
      capabilities: {
        ...codexGuiStatus.capabilities,
        models: [
          { id: "gpt-5.4", label: "5.4" },
          { id: "gpt-current", label: "Current Catalog Label" },
          { id: "gpt-hidden", label: "Hidden Model" },
        ],
      },
    };
    const crew = {
      version: 1 as const,
      policy: "crew-only" as const,
      roles: [
        {
          id: "sidekick",
          label: "Sidekick",
          selection: { agentKind: "codex", model: "gpt-current", effort: "low" },
        },
      ],
    };
    const thread = {
      ...guiThread,
      config: { ...guiThread.config, model: "gpt-current", crew },
    };
    useSharedSettings.setState({ hiddenModels: { codex: ["gpt-current", "gpt-hidden"] } });
    useAppStore.setState({
      threads: [thread],
      runtimeLaunchConfigByThreadId: {
        [thread.id]: { model: thread.config.model, crossagentMcp: true },
      },
    });
    renderComposer({ thread, agentStatus: status });
    const controls = composerControlsSpy.mock.lastCall?.[0] as ComposerControl[] | undefined;
    const crewControl = controls?.find((control) => control.kind === "crew");
    if (crewControl?.kind !== "crew") throw new Error("Crew control missing");
    const models = crewControl.model.leadProviders[0]!.capabilities.models;
    expect(models.map((model) => model.id)).toEqual(["gpt-5.4", "gpt-current"]);
    expect(models.find((model) => model.id === "gpt-current")?.label).toBe("Current Catalog Label");
  });

  it("applies a different-model same-provider saved Crew pick in one normalized config write", () => {
    const status: AgentStatus = {
      ...codexGuiStatus,
      capabilities: {
        ...codexGuiStatus.capabilities,
        mcpScope: { gui: "launch", terminal: "none" },
      },
    };
    const savedCrew = {
      id: "crew-saved",
      name: "Review board",
      lead: { agentKind: "codex", model: "gpt-5.5", effort: "low", fast: false },
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "claude", model: "opus-5.5", effort: "high" },
        },
      ],
      policy: "crew-only" as const,
      updatedAt: 1,
    };
    const thread = {
      ...guiThread,
      config: {
        model: "gpt-5.4",
        effort: "low",
        fast: false,
        crew: { version: 1 as const, roles: savedCrew.roles, policy: savedCrew.policy },
      },
    };
    useSharedSettings.setState({
      crews: [
        savedCrew,
        { ...savedCrew, id: "foreign", lead: { ...savedCrew.lead, agentKind: "claude" } },
      ],
    });
    useAppStore.setState({
      threads: [thread],
      runtimeLaunchConfigByThreadId: {
        [thread.id]: { model: thread.config.model, crossagentMcp: true },
      },
    });
    renderComposer({ thread, agentStatus: status });
    const controls = composerControlsSpy.mock.lastCall?.[0] as
      | Array<{
          kind?: string;
          crewSection?: {
            entries: Array<{ crewId: string }>;
            onSelect: (choice: { crewId: string }) => void;
          };
        }>
      | undefined;
    const picker = controls?.find((control) => control.kind === "provider-model");
    expect(picker?.crewSection?.entries.map((entry) => entry.crewId)).toEqual([savedCrew.id]);
    act(() => picker?.crewSection?.onSelect({ crewId: "foreign" }));
    expect(runtimeActions.changeThreadConfig).not.toHaveBeenCalled();
    act(() => picker?.crewSection?.onSelect({ crewId: savedCrew.id }));
    expect(runtimeActions.changeThreadConfig).toHaveBeenCalledTimes(1);
    expect(runtimeActions.changeThreadConfig).toHaveBeenCalledWith(
      thread.id,
      expect.objectContaining({
        model: "gpt-5.5",
        effort: "low",
        fast: false,
        crew: expect.objectContaining({ crewId: savedCrew.id }),
      }),
    );
    const crewControl = (controls as ComposerControl[]).find((control) => control.kind === "crew");
    if (crewControl?.kind !== "crew") throw new Error("Crew control missing");
    runtimeActions.changeThreadConfig.mockClear();
    act(() => crewControl.model.onLeadChange({ agentKind: "codex", model: "gpt-5.5" }));
    expect(runtimeActions.changeThreadConfig).toHaveBeenCalledWith(
      thread.id,
      expect.objectContaining({ model: "gpt-5.5" }),
    );
  });

  it("confirms before handing the crew to another provider's lead, then switches in place", async () => {
    const crewCapabilities = {
      ...codexGuiStatus.capabilities,
      mcpScope: { gui: "launch", terminal: "none" },
    } as AgentStatus["capabilities"];
    const status: AgentStatus = { ...codexGuiStatus, capabilities: crewCapabilities };
    const claudeStatus: AgentStatus = {
      ...codexGuiStatus,
      kind: "claude",
      label: "Claude",
      capabilities: {
        ...crewCapabilities,
        models: [{ id: "opus-5.5", label: "Opus 5.5" }],
      },
    };
    const crew = {
      version: 1 as const,
      name: "Review board",
      policy: "crew-only" as const,
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.4", effort: "low" },
        },
      ],
    };
    const thread = { ...guiThread, config: { model: "gpt-5.4", effort: "low", crew } };
    const originalStatuses = useAgentStatusesStore.getState().agentStatuses;
    useAgentStatusesStore.setState({ agentStatuses: [status, claudeStatus] });
    useAppStore.setState({
      threads: [thread],
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: new Date().toISOString(),
        },
      ],
      runtimeLaunchConfigByThreadId: {
        [thread.id]: { model: thread.config.model, crossagentMcp: true },
      },
      // Stored rows are what lets the handoff skip a provider extraction run.
      runtimeItemIdsByThread: { [thread.id]: ["u1"] },
      runtimeItemsByIdByThread: {
        [thread.id]: {
          u1: {
            id: "u1",
            type: "user_message",
            state: "completed",
            payload: { content: [{ kind: "text", text: "Fix the flaky test" }] },
            streams: {},
          },
        },
      },
    } as never);
    try {
      renderComposer({ thread, agentStatus: status });
      const latestControls = () =>
        composerControlsSpy.mock.lastCall?.[0] as ComposerControl[] | undefined;
      const crewControl = latestControls()?.find((control) => control.kind === "crew");
      if (crewControl?.kind !== "crew") throw new Error("Crew control missing");
      expect(crewControl.model.leadProviders.map((provider) => provider.kind)).toEqual([
        "codex",
        "claude",
      ]);

      runtimeActions.changeThreadConfig.mockClear();
      providerSwitchActions.switchThreadProviderInPlace.mockClear();
      act(() => crewControl.model.onLeadChange({ agentKind: "claude", model: "opus-5.5" }));
      const dialog = await screen.findByRole("alertdialog");
      const heading = within(dialog).getByText("Hand off the lead?");
      expect(heading).toBeInTheDocument();
      expect(heading.querySelector(".poracode-provider-icon")).toBeNull();
      const description = within(dialog).getByText(
        "Review board stays, with Claude · Opus 5.5 as lead.",
      );
      expect(description).toBeInTheDocument();
      expect(
        description.parentElement?.querySelector(
          ':scope > [aria-hidden="true"] .poracode-provider-icon',
        ),
      ).not.toBeNull();
      expect(runtimeActions.changeThreadConfig).not.toHaveBeenCalled();
      expect(providerSwitchActions.switchThreadProviderInPlace).not.toHaveBeenCalled();

      fireEvent.click(within(dialog).getByRole("button", { name: "Hand off" }));
      expect(providerSwitchActions.switchThreadProviderInPlace).toHaveBeenCalledWith(
        expect.objectContaining({
          thread: expect.objectContaining({ id: thread.id }),
          targetAgentKind: "claude",
          prompt: "",
          targetConfig: expect.objectContaining({ model: "opus-5.5", crew }),
          handoffContext: {
            strategy: "context-file",
            extracted: expect.objectContaining({ contentKind: "transcript" }),
          },
        }),
      );
      expect(runtimeActions.changeThreadConfig).not.toHaveBeenCalled();
    } finally {
      useAgentStatusesStore.setState({ agentStatuses: originalStatuses });
    }
  });

  it("hides crews in a plain thread picker", () => {
    const status: AgentStatus = {
      ...codexGuiStatus,
      capabilities: {
        ...codexGuiStatus.capabilities,
        mcpScope: { gui: "launch", terminal: "none" },
      },
    };
    const savedCrew = {
      id: "crew-other-lead",
      name: "Review board",
      lead: { agentKind: "claude", model: "claude-opus-5", effort: "high", fast: false },
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "claude", model: "claude-opus-5", effort: "low" },
        },
      ],
      policy: "crew-only" as const,
      updatedAt: 1,
    };
    const thread = { ...guiThread, config: { ...guiThread.config, model: "gpt-5.4" } };
    useSharedSettings.setState({ crews: [savedCrew] });
    useAppStore.setState({
      runtimeLaunchConfigByThreadId: {
        [thread.id]: { ...thread.config, crossagentMcp: true },
      },
    });
    renderComposer({ thread, agentStatus: status });
    const controls = composerControlsSpy.mock.lastCall?.[0] as
      | Array<{ kind?: string; crewSection?: { onSelect: (choice: { crewId: string }) => void } }>
      | undefined;
    const picker = controls?.find((control) => control.kind === "provider-model");
    expect(picker?.crewSection).toBeUndefined();
  });

  it("floats the composer bubbles in one anchored wrapper above the composer", () => {
    useGitStore.setState({
      statuses: {
        "project-1": {
          isRepo: true,
          branch: "main",
          tracking: "origin/main",
          hasRemote: true,
          remoteInfo: null,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 12,
          totalDeletions: 3,
        } as GitStatusResult,
      },
    });

    const { container } = render(
      composerElement({
        thread: {
          ...guiThread,
          worktreePath: "C:\\repo\\.poracode\\worktrees\\feature",
          worktreeBranch: "poracode/feature",
        },
      }),
    );

    // The bubbles keep an out-of-flow, right-aligned row above the composer;
    // the row spans the pane so the scroll button can center on it without
    // shadowing chat content.
    const wrapper = container.querySelector("div.absolute.inset-x-0.bottom-full");
    expect(wrapper).not.toBeNull();
    expect(wrapper).toHaveClass("z-10", "mb-1.5", "pointer-events-none");
    const row = screen.getByRole("button", { name: "Review changes" }).closest(".flex-wrap");
    expect(row).toHaveClass("justify-end", "items-center", "*:pointer-events-auto");
    expect(wrapper).toContainElement(row as HTMLElement);
  });

  it.each([false, true])(
    "uses desktop chips with a saved composer placement (remote: %s)",
    (remote) => {
      bridgeMock.isRemoteSession.mockReturnValue(remote);
      usePanelStore.setState({ threadDocksPanelOpen: false, rightPanelTab: "git" });
      useThreadBackgroundTasksDockStore.setState({
        finishedByThread: {
          [guiThread.id]: [
            {
              id: "done-1:100",
              taskId: "done-1",
              kind: "command",
              description: "Finished build",
              startedAt: 100,
              finishedAt: 200,
              status: "completed",
            },
          ],
        },
      });
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          [guiThread.id]: [{ taskId: "server", kind: "command", description: "pnpm dev" }],
        },
      });
      render(
        <ThreadComposerSection
          threadId={guiThread.id}
          fallbackThread={guiThread}
          agentStatus={codexGuiStatus}
          projectLocation={{ kind: "windows", path: "C:\\repo" }}
          paneCount={1}
          terminalPaneRef={{ current: null }}
          todoDockCollapsed={false}
          docksPlacement="composer"
          todoDockState={null}
          goalDockState={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship the dock",
            status: "active",
            action: "set",
          }}
          errorDockStates={[]}
          onGoalDockDismiss={() => undefined}
          onDismissError={() => undefined}
          onTodoDockCollapsedChange={() => undefined}
        />,
      );
      expect(screen.queryByLabelText("Background tasks")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Thread goal dock")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Show docks in the right panel" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("pnpm dev")).not.toBeInTheDocument();
      const bubbles = document.querySelectorAll("[data-dock-bubble]");
      expect([...bubbles].map((bubble) => bubble.getAttribute("data-dock-bubble"))).toEqual([
        "goal",
        "backgroundTasks",
      ]);
      expect(bubbles[1]).toHaveTextContent("1");
      expect(bubbles[1]).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(bubbles[1]!);

      expect(screen.queryByText("pnpm dev")).not.toBeInTheDocument();
      expect(usePanelStore.getState().threadDocksPanelOpen).toBe(true);
      expect(usePanelStore.getState().threadDocksFocus).toBe("backgroundTasks");
    },
  );

  function composerElement(opts?: {
    thread?: Thread;
    agentStatus?: AgentStatus;
    autoFocusComposer?: boolean;
    errorDockStates?: ThreadErrorDockState[];
    onDismissError?: (sourceItemId: string) => void;
    onSubmitInput?: (prompt: string, segments?: unknown) => Promise<void>;
    onOpenProjectRelativePath?: (path: string, lineNumber?: number) => void;
    pickFiles?: () => Promise<string[] | null>;
    importFiles?: (files: readonly File[]) => Promise<string[]>;
    onComposerInsetChange?: (inset: number) => void;
  }) {
    const thread = opts?.thread ?? guiThread;
    const agentStatus = opts?.agentStatus ?? codexGuiStatus;
    return (
      <ThreadComposerSection
        threadId={thread.id}
        fallbackThread={thread}
        agentStatus={agentStatus}
        projectLocation={{ kind: "windows", path: "C:\\repo" }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={opts?.errorDockStates ?? []}
        onGoalDockDismiss={() => undefined}
        onDismissError={opts?.onDismissError ?? (() => undefined)}
        {...(opts?.onSubmitInput ? { onSubmitInput: opts.onSubmitInput } : {})}
        {...(opts?.autoFocusComposer !== undefined
          ? { autoFocusComposer: opts.autoFocusComposer }
          : {})}
        {...(opts?.onOpenProjectRelativePath
          ? { onOpenProjectRelativePath: opts.onOpenProjectRelativePath }
          : {})}

        {...(opts?.pickFiles ? { pickFiles: opts.pickFiles } : {})}
        {...(opts?.importFiles ? { importFiles: opts.importFiles } : {})}
        {...(opts?.onComposerInsetChange
          ? { onComposerInsetChange: opts.onComposerInsetChange }
          : {})}
        onTodoDockCollapsedChange={() => undefined}
      />
    );
  }

  function renderComposer(opts?: {
    thread?: Thread;
    agentStatus?: AgentStatus;
    autoFocusComposer?: boolean;
    errorDockStates?: ThreadErrorDockState[];
    onDismissError?: (sourceItemId: string) => void;
    onSubmitInput?: ReturnType<typeof vi.fn<(prompt: string, segments?: unknown) => Promise<void>>>;
    onOpenProjectRelativePath?: (path: string, lineNumber?: number) => void;
    pickFiles?: () => Promise<string[] | null>;
    importFiles?: (files: readonly File[]) => Promise<string[]>;
    onComposerInsetChange?: (inset: number) => void;
  }) {
    const onSubmitInput =
      opts?.onSubmitInput ??
      vi.fn<(prompt: string, segments?: unknown) => Promise<void>>(() => Promise.resolve());
    const result = render(composerElement({ ...opts, onSubmitInput }));
    return { ...result, onSubmitInput };
  }

  it("replaces an unsupported-presentation error with runtime installation guidance and blocks sending", async () => {
    const originalProjects = useAppStore.getState().projects;
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const kind = "fixture-install-required";
    registerComposerRuntimeRequirement(kind, () => ({
      description: msg`Not installed`,
      installLabel: msg`Install ACP`,
      registryAgentId: "fixture-runtime",
    }));
    try {
      const thread = { ...guiThread, agentKind: kind, status: "error" as const };
      const agentStatus = { ...codexGuiStatus, kind };
      const error = `Agent ${kind} does not support gui presentation (declared: terminal).`;
      const { onSubmitInput, rerender } = renderComposer({
        thread,
        agentStatus: { ...agentStatus, authState: "missing" },
        errorDockStates: [{ sourceItemId: "error", message: error }],
      });
      typeComposerText(screen.getByRole("textbox"), "keep this prompt");
      expect(screen.getByRole("button", { name: "Install ACP" })).toBeInTheDocument();
      expect(screen.queryByText("Sign in required")).not.toBeInTheDocument();
      expect(screen.queryByText(error)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "send" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "send" }));
      expect(onSubmitInput).not.toHaveBeenCalled();
      registerComposerRuntimeRequirement(kind, () => undefined);
      rerender(composerElement({ thread, agentStatus, onSubmitInput }));
      expect(screen.queryByRole("button", { name: "Install ACP" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "send" })).not.toBeDisabled();
    } finally {
      registerComposerRuntimeRequirement(kind, () => undefined);
      await act(() => useAppStore.setState({ projects: originalProjects }));
    }
  });

  it.each(["Explain the code", "$review Explain the code", "/model", "/btw Explain the code"])(
    "resends the unanswered text literally (%s) and hides resume after Stop",
    async (prompt) => {
      const thread = {
        ...guiThread,
        status: "inactive" as const,
        interruptedTurn: "error" as const,
        slashCommands: [
          {
            id: "review",
            label: "Review",
            section: "skills" as const,
            skillName: "review",
            skillInvocation: "/skill:review",
            skillPath: "/skills/review/SKILL.md",
            skillProvider: "Example",
            skillScope: "project" as const,
          },
        ],
      };
      useAppStore.setState({
        threads: [thread],
        runtimeItemIdsByThread: { [thread.id]: ["last-user"] },
        runtimeItemsByIdByThread: {
          [thread.id]: {
            "last-user": {
              id: "last-user",
              type: "user_message",
              state: "completed",
              streams: {},
              payload: { content: [{ kind: "text", text: prompt }] },
            },
          },
        },
      });
      const { onSubmitInput } = renderComposer({ thread });
      fireEvent.click(screen.getByRole("button", { name: "Resend last message" }));
      await waitFor(() =>
        expect(onSubmitInput).toHaveBeenCalledWith(prompt, [{ kind: "text", content: prompt }]),
      );
      await act(() => useAppStore.setState({ threads: [{ ...guiThread, status: "inactive" }] }));
      expect(screen.queryByRole("button", { name: "Resend last message" })).toBeNull();
    },
  );

  it.each([false, true])(
    "keeps async questions actionable alongside ordinary messages (compact: %s)",
    async (compact) => {
      if (compact)
        vi.stubGlobal(
          "matchMedia",
          vi.fn((query: string) => ({
            media: query,
            matches: query === "(max-width: 767px)",
            onchange: null,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            addListener: () => undefined,
            removeListener: () => undefined,
            dispatchEvent: () => true,
          })),
        );
      const question = {
        id: "async-question",
        type: "assistant_message" as const,
        state: "completed" as const,
        streams: {},
        payload: {
          content: [],
          replyForm: {
            questions: [
              {
                id: "scope",
                question: "Which scope?",
                options: [{ optionId: "focused", label: "Focused" }],
              },
            ],
          },
        },
      };
      useAppStore.setState({
        runtimeItemIdsByThread: { [guiThread.id]: [question.id] },
        runtimeItemsByIdByThread: { [guiThread.id]: { [question.id]: question } },
      });
      const { container, onSubmitInput } = renderComposer();
      expect(screen.getByRole("listbox", { name: "Which scope?" })).toBeInTheDocument();
      expect(
        screen
          .getByText("Which scope?")
          .closest(compact ? ".m-thread-action-docks" : '[data-testid="thread-composer"]'),
      ).not.toBeNull();
      const editor = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
      typeComposerText(editor, "Continue checking the build.");
      fireEvent.click(screen.getByRole("button", { name: "send" }));
      await waitFor(() =>
        expect(onSubmitInput).toHaveBeenCalledWith("Continue checking the build.", [
          { kind: "text", content: "Continue checking the build." },
        ]),
      );
    },
  );

  it("puts the add menu on the collapsed compact launcher", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );

    const { container } = renderComposer();
    const collapsedAdd = container.querySelector<HTMLElement>(".poracode-composer-collapsed-add");

    expect(collapsedAdd).not.toBeNull();
    expect(composerAddMenuSpy).toHaveBeenCalled();
  });

  it("shows the collapsed pill's send slot once a file is attached from its +", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );
    const pickFiles = vi
      .fn<() => Promise<string[] | null>>()
      .mockResolvedValue(["C:\\attachments\\note.txt"]);
    renderComposer({ pickFiles });
    const dock = screen.getByRole("textbox").closest(".m-thread-compose-dock");
    expect(dock).not.toHaveAttribute("data-input-has-content");

    const menu = composerAddMenuSpy.mock.lastCall?.[0] as { onPickFiles?: () => void };
    await act(async () => {
      menu.onPickFiles?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    // An attachment makes the draft submittable, so the collapsed pill must
    // acknowledge it and pin send instead of looking like an empty launcher.
    await waitFor(() => expect(dock).toHaveAttribute("data-input-has-content"));
  });

  describe.each([
    ["a stored session", { ...guiThread, status: "inactive", canResumeWithConfig: false }],
    ["configuration only", { ...guiThread, status: "inactive", sessionRef: undefined }],
  ] as const)("inactive GUI resume with %s", (_source, thread) => {
    it("enables the editor and submits through the canonical runtime action", async () => {
      render(composerElement({ thread }));
      const input = screen.getByRole("textbox");
      const send = screen.getByRole("button", { name: "send" });
      expect(input).toHaveAttribute("contenteditable", "true");
      expect(send).toHaveAttribute("data-submit-disabled", "true");
      typeComposerText(input, "resume this thread");
      await waitFor(() => expect(send).toHaveAttribute("data-submit-disabled", "false"));
      fireEvent.click(send);

      await waitFor(() =>
        expect(runtimeActions.submitThreadInput).toHaveBeenCalledExactlyOnceWith(
          thread.id,
          "resume this thread",
          [{ kind: "text", content: "resume this thread" }],
          { clientContext: undefined },
        ),
      );
      expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
      expect(bridgeMock.queueThreadFollowUp).not.toHaveBeenCalled();
      expect(input).toBeEmptyDOMElement();
    });

    it.each(["authentication", "connection"] as const)(
      "blocks submission while awaiting %s",
      async (guard) => {
        if (guard === "connection") {
          useAppStore.setState({ connectingThreadIds: { [thread.id]: "connection-1" } });
        }
        render(
          composerElement({
            thread,
            agentStatus: {
              ...codexGuiStatus,
              authState: guard === "authentication" ? "missing" : "authenticated",
            },
          }),
        );
        const input = screen.getByRole("textbox");
        typeComposerText(input, "keep this draft");
        const send = screen.getByRole("button", { name: "send" });
        expect(send).toHaveAttribute("data-submit-disabled", "true");
        fireEvent.click(send);
        fireEvent.keyDown(input, { key: "Enter" });
        await act(async () => Promise.resolve());

        expect(runtimeActions.submitThreadInput).not.toHaveBeenCalled();
        expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
        expect(bridgeMock.queueThreadFollowUp).not.toHaveBeenCalled();
        expect(input).toHaveTextContent("keep this draft");
      },
    );

    it("blocks another submit until the resume send settles", async () => {
      let finishSubmit!: () => void;
      runtimeActions.submitThreadInput.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishSubmit = resolve;
        }),
      );
      render(composerElement({ thread }));
      const input = screen.getByRole("textbox");
      const send = screen.getByRole("button", { name: "send" });
      typeComposerText(input, "first prompt");
      fireEvent.click(send);
      await waitFor(() => expect(runtimeActions.submitThreadInput).toHaveBeenCalledTimes(1));

      typeComposerText(input, "next prompt");
      expect(send).toHaveAttribute("data-submit-disabled", "true");
      fireEvent.click(send);
      fireEvent.keyDown(input, { key: "Enter" });
      await act(async () => Promise.resolve());
      expect(runtimeActions.submitThreadInput).toHaveBeenCalledTimes(1);
      expect(input).toHaveTextContent("next prompt");
      expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
      expect(bridgeMock.queueThreadFollowUp).not.toHaveBeenCalled();

      await act(async () => finishSubmit());
      await waitFor(() => expect(send).toHaveAttribute("data-submit-disabled", "false"));
      fireEvent.click(send);
      await waitFor(() => expect(runtimeActions.submitThreadInput).toHaveBeenCalledTimes(2));
      expect(runtimeActions.submitThreadInput).toHaveBeenNthCalledWith(
        2,
        thread.id,
        "next prompt",
        [{ kind: "text", content: "next prompt" }],
        { clientContext: undefined },
      );
    });
  });

  it.each([
    [
      "a GUI thread without a session or config resume",
      { ...guiThread, status: "inactive", sessionRef: undefined, canResumeWithConfig: false },
      codexGuiStatus,
    ],
    [
      "a terminal thread with resume metadata",
      { ...terminalThread, status: "inactive" },
      claudeTerminalStatus,
    ],
  ] as const)("keeps %s disabled", async (_label, thread, agentStatus) => {
    render(composerElement({ thread, agentStatus }));
    const input = screen.getByRole("textbox");
    expect(input).toHaveAttribute("contenteditable", "false");
    expect(input).toHaveAttribute("aria-disabled", "true");
    typeComposerText(input, "should not resume");
    const send = screen.getByRole("button", { name: "send" });
    expect(send).toHaveAttribute("data-submit-disabled", "true");
    fireEvent.click(send);
    await act(async () => Promise.resolve());

    expect(runtimeActions.submitThreadInput).not.toHaveBeenCalled();
    expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
    expect(bridgeMock.queueThreadFollowUp).not.toHaveBeenCalled();
  });

  describe.each([
    ["GUI", guiThread, codexGuiStatus],
    ["CLI", terminalThread, claudeTerminalStatus],
  ] as const)("IME keyboard handling in the %s composer", (_surface, thread, agentStatus) => {
    it.each([
      { isComposing: true, keyCode: 13 },
      { isComposing: false, keyCode: 229 },
    ])(
      "preserves candidate-confirming Enter and its replay before exactly one ordinary submit (isComposing=$isComposing, keyCode=$keyCode)",
      async (compositionFlags) => {
        const { onSubmitInput } = renderComposer({ thread, agentStatus });
        const editor = screen.getByRole("textbox");
        typeComposerText(editor, "日本語");

        for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
          const confirmation = keyDownAt(
            editor,
            {
              key: "Enter",
              ...compositionFlags,
              ...modifiers,
            },
            100,
          );
          fireEvent(editor, confirmation);
          fireEvent.compositionEnd(editor, { data: "日本語" });
          fireEvent.keyUp(editor, { key: "Enter" });
          const replay = keyDownAt(editor, { key: "Enter", keyCode: 13, ...modifiers }, 100);
          fireEvent(editor, replay);
          await act(async () => Promise.resolve());
          expect(confirmation.defaultPrevented).toBe(false);
          expect(replay.defaultPrevented).toBe(true);
          expect(editor).toHaveTextContent("日本語");
          expect(onSubmitInput).not.toHaveBeenCalled();
          expect(bridgeMock.queueThreadFollowUp).not.toHaveBeenCalled();
          expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
        }

        const nextPress = keyDownAt(editor, { key: "Enter", keyCode: 13 }, 101);
        fireEvent(editor, nextPress);
        await waitFor(() => {
          expect(onSubmitInput).toHaveBeenCalledExactlyOnceWith("日本語", [
            { kind: "text", content: "日本語" },
          ]);
          expect(editor).toBeEmptyDOMElement();
        });
      },
    );

    it.each([
      { isComposing: true, keyCode: 13 },
      { isComposing: false, keyCode: 229 },
    ])(
      "keeps slash autocomplete open during IME confirmation (isComposing=$isComposing, keyCode=$keyCode)",
      async (compositionFlags) => {
        const { onSubmitInput } = renderComposer({
          thread: {
            ...thread,
            slashCommands: [{ id: "review", label: "Review code", section: "skills" }],
          },
          agentStatus,
        });
        const editor = screen.getByRole("textbox");
        typeComposerText(editor, "/rev");
        expect(await screen.findByRole("option", { name: /review/i })).toBeInTheDocument();

        const confirmation = keyDownAt(editor, { key: "Enter", ...compositionFlags }, 100);
        fireEvent(editor, confirmation);
        const replay = keyDownAt(editor, { key: "Enter", keyCode: 13 }, 100);
        fireEvent(editor, replay);
        await act(async () => Promise.resolve());
        expect(confirmation.defaultPrevented).toBe(false);
        expect(replay.defaultPrevented).toBe(true);
        expect(editor).toHaveTextContent("/rev");
        expect(editor.querySelector("[data-slash-command]")).toBeNull();
        expect(screen.getByRole("option", { name: /review/i })).toBeInTheDocument();
        expect(onSubmitInput).not.toHaveBeenCalled();

        const selection = keyDownAt(editor, { key: "Enter" }, 101);
        fireEvent(editor, selection);
        expect(editor.querySelector("[data-slash-command]")).toHaveAttribute(
          "data-slash-command",
          "review",
        );
        expect(screen.queryByRole("option", { name: /review/i })).not.toBeInTheDocument();
        expect(onSubmitInput).not.toHaveBeenCalled();
      },
    );

    it.each([{}, { ctrlKey: true }, { metaKey: true }])(
      "submits ASCII exactly once with non-composing Enter and modifiers %j",
      async (modifiers) => {
        const { onSubmitInput } = renderComposer({ thread, agentStatus });
        const editor = screen.getByRole("textbox");
        typeComposerText(editor, "hello");
        fireEvent.keyDown(editor, { key: "Enter", keyCode: 13, ...modifiers });
        await waitFor(() =>
          expect(onSubmitInput).toHaveBeenCalledExactlyOnceWith("hello", [
            { kind: "text", content: "hello" },
          ]),
        );
      },
    );

    it("leaves Shift+Enter available for a newline after IME confirmation", async () => {
      const { onSubmitInput } = renderComposer({ thread, agentStatus });
      const editor = screen.getByRole("textbox");
      typeComposerText(editor, "日本語");
      fireEvent(editor, keyDownAt(editor, { key: "Enter", keyCode: 229 }, 100));
      const newline = keyDownAt(editor, { key: "Enter", keyCode: 13, shiftKey: true }, 101);
      fireEvent(editor, newline);
      await act(async () => Promise.resolve());

      expect(newline.defaultPrevented).toBe(false);
      expect(editor).toHaveTextContent("日本語");
      expect(onSubmitInput).not.toHaveBeenCalled();
    });
  });

  it.each([
    { status: "idle" as const, resumable: true },
    { status: "inactive" as const, resumable: true },
    { status: "inactive" as const, resumable: false },
  ])("uses live session options without granting recovery eligibility: %j", (state) => {
    renderComposer({
      thread: {
        ...guiThread,
        status: state.status,
        ...(state.resumable ? {} : { sessionRef: undefined, canResumeWithConfig: false }),
        config: { ...guiThread.config, effort: "high" },
        sessionConfigOptions: [
          {
            id: "model-select",
            type: "select",
            role: "model",
            currentValue: guiThread.config.model,
            values: [{ value: guiThread.config.model, name: "Example model" }],
            groups: [],
          },
          {
            id: "reasoning-select",
            type: "select",
            role: "effort",
            currentValue: "high",
            values: ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value })),
            groups: [],
          },
        ],
      },
      agentStatus: {
        ...codexGuiStatus,
        capabilities: {
          ...codexGuiStatus.capabilities,
          modelEfforts: { [guiThread.config.model]: ["medium", "high", "max"] },
          presentationCapabilities: {
            gui: {
              models: codexGuiStatus.capabilities.models,
              efforts: ["medium", "high", "max"],
              modelEfforts: { [guiThread.config.model]: ["medium", "high", "max"] },
            },
          },
        },
      },
    });
    expect(screen.getByTestId("effort-options")).toHaveTextContent("low,medium,high,xhigh,max");
    expect(screen.getByRole("textbox")).toHaveAttribute(
      "contenteditable",
      state.resumable ? "true" : "false",
    );
    expect(screen.getByRole("textbox")).toHaveAttribute(
      "aria-placeholder",
      state.status === "idle" || state.resumable
        ? `Ask ${codexGuiStatus.label} anything about this workspace`
        : "",
    );
    expect(runtimeActions.changeThreadConfig).not.toHaveBeenCalled();
    expect(runtimeActions.submitThreadInput).not.toHaveBeenCalled();
  });

  it("omits client-inherent tools from chat controls without altering session bindings", () => {
    const thread = { ...guiThread, config: { ...guiThread.config, chromeMcp: true } };
    const { rerender } = render(
      <ImplicitMcpServersContext value={["chrome"]}>
        {composerElement({ thread })}
      </ImplicitMcpServersContext>,
    );
    const menu = () =>
      composerAddMenuSpy.mock.lastCall?.[0] as {
        mcpServers: ComposerMcpMenuItem[];
      };
    expect(menu().mcpServers.map((item) => item.descriptor.id)).not.toContain("chrome");
    expect(thread.config.chromeMcp).toBe(true);
    expect(runtimeActions.changeThreadConfig).not.toHaveBeenCalled();
    rerender(composerElement({ thread }));
    expect(menu().mcpServers.find((item) => item.descriptor.id === "chrome")?.visible).toBe(true);
  });

  it.each([false, true])(
    "shows genuine history failures in the composer (compact: %s)",
    async (compact) => {
      if (compact)
        vi.stubGlobal(
          "matchMedia",
          vi.fn((query: string) => ({
            media: query,
            matches: query === "(max-width: 767px)",
            onchange: null,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            addListener: () => undefined,
            removeListener: () => undefined,
            dispatchEvent: () => true,
          })),
        );
      const recover = vi.fn<(threadId: string) => void>();
      const uninstall = installRuntimeHistoryRecovery(recover);
      try {
        useAppStore.setState({ runtimeHydrationStatus: { [guiThread.id]: "failed" } });
        const { rerender, unmount } = renderComposer();
        const message = screen.getByText("Messages could not be loaded.");
        const dock = message.closest("section")!;
        expect(dock).toHaveAttribute("data-placement", "composer");
        expect(within(dock).getByText("Warning")).toBeInTheDocument();
        fireEvent.click(within(dock).getByRole("button", { name: "Retry" }));
        expect(recover).toHaveBeenCalledExactlyOnceWith(guiThread.id);
        await act(async () => {
          useAppStore.getState().setRuntimeHydrationStatus(guiThread.id, null);
        });
        expect(screen.queryByText("Messages could not be loaded.")).not.toBeInTheDocument();
        await act(async () => {
          useAppStore.setState({ runtimeHydrationStatus: { [terminalThread.id]: "failed" } });
        });
        rerender(composerElement({ thread: terminalThread, agentStatus: claudeTerminalStatus }));
        expect(screen.queryByText("Messages could not be loaded.")).not.toBeInTheDocument();
        unmount();
      } finally {
        uninstall();
      }
    },
  );

  it.each([false, true])(
    "shows the history notice in the composer docks for chat threads only (compact: %s)",
    (compact) => {
      if (compact)
        vi.stubGlobal(
          "matchMedia",
          vi.fn((query: string) => ({
            media: query,
            matches: query === "(max-width: 767px)",
            onchange: null,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            addListener: () => undefined,
            removeListener: () => undefined,
            dispatchEvent: () => true,
          })),
        );
      const notice = {
        kind: "history-incomplete" as const,
        source: "exact" as const,
        reason: "thread-bytes" as const,
        refusedEvents: 21,
        refusedBytes: 1401655,
        acknowledgedCount: 1,
        firstAcknowledgedAt: 1,
        lastAcknowledgedAt: 2,
      };
      try {
        recordThreadHistoryNoticeRead(guiThread.id, "local", notice);
        recordThreadHistoryNoticeRead(terminalThread.id, "local", notice);
        useAppStore.setState({ runtimeHydrationStatus: { [guiThread.id]: "failed" } });
        const { unmount } = renderComposer();
        expect(screen.getByRole("button", { name: "Dismiss warning" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
        unmount();

        renderComposer({ thread: terminalThread, agentStatus: claudeTerminalStatus });
        expect(screen.queryByRole("button", { name: "Dismiss warning" })).toBeNull();
      } finally {
        __resetThreadHistoryNoticeStoreForTest();
      }
    },
  );

  it("hides provider controls for active terminal threads", () => {
    renderComposer({
      thread: { ...terminalThread, config: { model: "claude", effort: "low" } },
      agentStatus: {
        ...claudeTerminalStatus,
        capabilities: {
          ...claudeTerminalStatus.capabilities,
          models: [
            { id: "claude", label: "Claude" },
            { id: "opus", label: "Opus" },
          ],
          efforts: ["low", "high"],
          modelEfforts: {
            claude: ["low", "high"],
            opus: ["high"],
          },
        },
      },
    });

    expect(screen.getByTestId("control-kinds")).toBeEmptyDOMElement();
  });

  it("does not offer plugin-backed MCPs as @ mentions", () => {
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getBoundingClientRect",
    );
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0 }),
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: () => undefined,
    });
    try {
      renderComposer();
      const input = screen.getByRole("textbox");
      typeComposerText(input, "@ter");
      expect(screen.queryByRole("option")).not.toBeInTheDocument();
      typeComposerText(input, "@bro");
      expect(screen.queryByRole("option")).not.toBeInTheDocument();
    } finally {
      cleanup();
      if (rangeRectDescriptor) {
        Object.defineProperty(Range.prototype, "getBoundingClientRect", rangeRectDescriptor);
      } else {
        Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
      }
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      }
    }
  });

  it("hides @Terminal when the provider owns MCP configuration", () => {
    renderComposer({
      agentStatus: {
        ...codexGuiStatus,
        capabilities: {
          ...codexGuiStatus.capabilities,
          mcpConfigSource: "agentSettings",
        },
      },
    });
    const input = screen.getByRole("textbox");
    typeComposerText(input, "@ter");

    expect(screen.queryByRole("option")).not.toBeInTheDocument();
  });

  it("shows provider-owned enabled MCPs in the indicator and @ mentions", () => {
    useAppStore.setState({
      runtimeLaunchConfigByThreadId: {
        [guiThread.id]: { model: "gpt-5.4", crossagentMcp: true },
      },
      mcpLaunchCustomServerNamesByThreadId: {
        [guiThread.id]: ["Vision-MCP"],
      },
    });
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getBoundingClientRect",
    );
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0 }),
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: () => undefined,
    });

    try {
      renderComposer({
        agentStatus: {
          ...codexGuiStatus,
          capabilities: {
            ...codexGuiStatus.capabilities,
            mcpConfigSource: "agentSettings",
          },
        },
      });

      const menuProps = composerAddMenuSpy.mock.lastCall?.[0] as {
        mcpServers: Array<{ descriptor: { id: string }; visible: boolean }>;
        customMcpServers: Array<{ name: string; enabled: boolean }>;
        readOnly: boolean;
      };
      expect(
        menuProps.mcpServers
          .filter((server) => server.visible)
          .map((server) => server.descriptor.id),
      ).toEqual(["crossagents"]);
      expect(menuProps.customMcpServers).toEqual([
        expect.objectContaining({ name: "Vision-MCP", enabled: true }),
      ]);
      expect(menuProps.readOnly).toBe(true);

      const input = screen.getByRole("textbox");
      typeComposerText(input, "@cro");
      expect(screen.queryByRole("option")).not.toBeInTheDocument();

      typeComposerText(input, "@vis");
      expect(screen.getByRole("option")).toHaveTextContent("Vision-MCP");
    } finally {
      cleanup();
      if (rangeRectDescriptor) {
        Object.defineProperty(Range.prototype, "getBoundingClientRect", rangeRectDescriptor);
      } else {
        Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
      }
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      }
    }
  });

  it("does not report client-local custom MCPs for a remote provider-owned thread", () => {
    useAppStore.setState({
      runtimeLaunchConfigByThreadId: {
        [guiThread.id]: { model: "gpt-5.4", crossagentMcp: true },
      },
      mcpLaunchCustomServerNamesByThreadId: {
        [guiThread.id]: ["Client-only MCP"],
      },
    });

    renderComposer({
      thread: { ...guiThread, remoteServerId: "desktop-1", remoteId: "remote-thread-1" },
      agentStatus: {
        ...codexGuiStatus,
        capabilities: {
          ...codexGuiStatus.capabilities,
          mcpConfigSource: "agentSettings",
        },
      },
    });

    const menuProps = composerAddMenuSpy.mock.lastCall?.[0] as {
      customMcpServers: unknown[];
    };
    expect(menuProps.customMcpServers).toEqual([]);
  });

  it("uses GUI presentation capabilities for slash commands and /fast submission", () => {
    const divergentStatus: AgentStatus = {
      ...codexGuiStatus,
      capabilities: {
        ...codexGuiStatus.capabilities,
        models: [{ id: "cli-model", label: "CLI model" }],
        efforts: [],
        modelEfforts: {},
        fastModels: [],
        liveInputMode: "terminal",
        presentationMode: "terminal",
        presentationModes: ["terminal", "gui"],
        presentationCapabilities: {
          gui: {
            models: [{ id: "gpt-5.4", label: "5.4" }],
            efforts: ["high"],
            defaultEffort: "high",
            modelEfforts: { "gpt-5.4": ["high"] },
            fastModels: ["gpt-5.4"],
            modes: ["agent"],
            approvalPolicies: [{ id: "on-request", label: "On Request" }],
            sandboxModes: [{ id: "workspace-write", label: "Workspace Write" }],
            supportsResume: true,
            supportsDirectInput: true,
            liveInputMode: "server",
            presentationMode: "gui",
            settingDefs: [],
          },
        },
      },
    };
    renderComposer({ agentStatus: divergentStatus });

    const input = screen.getByRole("textbox");
    typeComposerText(input, "/fast");

    expect(screen.getByRole("option", { name: /\/fast/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "send" }));

    expect(runtimeActions.changeThreadConfig).toHaveBeenCalledWith(guiThread.id, {
      model: "gpt-5.4",
      fast: true,
    });
  });

  it.each([
    { key: "Tab", shiftKey: true, data: "\x1b[Z" },
    { key: "t", ctrlKey: true, data: "\x14" },
    { key: "t", metaKey: true, data: "\x14" },
  ])("orders terminal composer shortcuts after pending input ($key)", async ({ data, ...keys }) => {
    const first = Promise.withResolvers<void>();
    const write = vi
      .fn<(data: string) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);
    const queue = new TerminalInputQueue(
      write,
      () => true,
      () => undefined,
    );
    const unregister = registerTerminalInputQueue(terminalThread.id, queue);
    try {
      renderComposer({ thread: terminalThread, agentStatus: claudeTerminalStatus });
      queue.enqueue("typed");
      fireEvent.keyDown(screen.getByRole("textbox"), keys);
      expect(write.mock.calls).toEqual([["typed"]]);
      await act(async () => {
        first.resolve();
        await first.promise;
      });
      expect(write.mock.calls).toEqual([["typed"], [data]]);
    } finally {
      unregister();
    }
  });

  it.each([
    { key: "Tab", shiftKey: true },
    { key: "t", ctrlKey: true },
    { key: "t", metaKey: true },
  ])("reports a terminal shortcut when no terminal queue is mounted ($key)", (keys) => {
    renderComposer({ thread: terminalThread, agentStatus: claudeTerminalStatus });
    fireEvent.keyDown(screen.getByRole("textbox"), keys);
    expect(toastDangerSpy).toHaveBeenCalledWith(
      "Terminal input failed. Some input may not have reached the shell. Reopen the terminal before typing again.",
    );
  });

  it("hides the terminal composer collapse button in remote sessions", () => {
    const { unmount } = renderComposer({
      thread: terminalThread,
      agentStatus: claudeTerminalStatus,
    });
    expect(screen.getByRole("button", { name: "Collapse composer" })).toBeInTheDocument();
    unmount();

    bridgeMock.isRemoteSession.mockReturnValue(true);
    renderComposer({
      thread: terminalThread,
      agentStatus: claudeTerminalStatus,
    });

    expect(screen.queryByRole("button", { name: "Collapse composer" })).not.toBeInTheDocument();
  });

  it("starts the canonical GUI composer in the old PWA floating dock on compact layouts", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );

    renderComposer();

    const input = screen.getByRole("textbox");
    const section = input.closest(".poracode-thread-composer-section");
    const dock = input.closest(".m-thread-compose-dock");
    expect(section).toHaveAttribute("data-compact-collapsed");
    expect(section?.querySelector("[inert]")).toBeNull();
    expect(dock).not.toHaveAttribute("data-expanded");
    expect(dock).not.toHaveAttribute("data-input-has-content");

    // WebKit leaves a filler <br> in an empty contenteditable. Compact chrome
    // must follow the composer's semantic text state, not DOM child count, or
    // the full selector row flashes together with the compact summary.
    input.innerHTML = "<br>";
    fireEvent.input(input);
    expect(dock).not.toHaveAttribute("data-input-has-content");

    typeComposerText(input, "Follow up");
    expect(dock).toHaveAttribute("data-input-has-content");

    fireEvent.focus(input);

    expect(dock).toHaveAttribute("data-expanded");
    fireEvent.click(screen.getByRole("button", { name: "Collapse composer" }));
    expect(dock).not.toHaveAttribute("data-expanded");
  });

  it("marks the collapsed empty pill of a working thread to keep its stop control", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );

    const { unmount } = renderComposer({
      thread: { ...guiThread, status: "working", attention: "working" },
    });
    const dock = screen.getByRole("textbox").closest(".m-thread-compose-dock");
    expect(dock).toHaveAttribute("data-thread-working");
    expect(dock).not.toHaveAttribute("data-expanded");
    expect(dock).not.toHaveAttribute("data-input-has-content");
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    unmount();

    renderComposer();
    expect(screen.getByRole("textbox").closest(".m-thread-compose-dock")).not.toHaveAttribute(
      "data-thread-working",
    );
  });

  it("reports the transcript inset from the rendered dock geometry", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );
    const observed: { callback: ResizeObserverCallback; target: Element }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class ResizeObserver {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(target: Element) {
          observed.push({ callback: this.callback, target });
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const onComposerInsetChange = vi.fn<(inset: number) => void>();
    // The real nesting: the chat scroller and the composer section share the
    // thread pane, and the dock's offset comes from its positioned ancestor.
    render(
      <div data-poracode-thread-pane="">
        <div data-poracode-chat-scroller="true" />
        {composerElement({ onComposerInsetChange })}
      </div>,
    );
    const scroller = document.querySelector<HTMLElement>("[data-poracode-chat-scroller]")!;
    const input = screen.getByRole("textbox");
    const dock = input.closest<HTMLElement>(".m-thread-compose-dock")!;
    const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
    // 844px viewport, 34px safe area plus the 12px offset, 98px dock.
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 844));
    const dockRect = vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(rect(700, 798));
    const resizeDock = (blockSize: number) => {
      const latest = observed.filter((entry) => entry.target === dock).at(-1);
      act(() => {
        latest?.callback(
          [
            {
              borderBoxSize: [{ blockSize, inlineSize: 360 }],
              target: dock,
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      });
    };

    resizeDock(98);
    expect(onComposerInsetChange).toHaveBeenLastCalledWith(144);

    // The expanded composer is taller and the transcript stays readable.
    fireEvent.focus(input);
    expect(dock).toHaveAttribute("data-expanded");
    dockRect.mockReturnValue(rect(520, 798));
    resizeDock(278);
    expect(onComposerInsetChange).toHaveBeenLastCalledWith(324);

    // A keyboard lift translates the dock without resizing it.
    dockRect.mockReturnValue(rect(220, 498));
    act(() => {
      dock.dispatchEvent(new Event("transitionend", { bubbles: true }));
    });
    expect(onComposerInsetChange).toHaveBeenLastCalledWith(624);
  });

  it("collapses the compact floating dock after the canonical submit succeeds", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );
    const { onSubmitInput } = renderComposer();
    const input = screen.getByRole("textbox");
    const dock = input.closest(".m-thread-compose-dock");
    typeComposerText(input, "Ship it");
    fireEvent.focus(input);

    expect(dock).toHaveAttribute("data-expanded");
    fireEvent.click(screen.getByRole("button", { name: "send" }));

    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalledWith("Ship it", [{ kind: "text", content: "Ship it" }]);
      expect(dock).not.toHaveAttribute("data-expanded");
    });
  });

  it("keeps send enabled while dictating and sends once the transcript lands", async () => {
    fakeDictation.active = false;
    const { onSubmitInput } = renderComposer();
    const send = screen.getByRole("button", { name: "send" });
    expect(send).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "start-dictation" }));
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    fireEvent.click(send);
    expect(onSubmitInput).not.toHaveBeenCalled();

    await act(async () => fakeDictation.finish?.("committed"));
    await waitFor(() =>
      expect(onSubmitInput).toHaveBeenCalledExactlyOnceWith("dictated words", [
        { kind: "text", content: "dictated words" },
      ]),
    );
  });

  it("drops a pending send when the dictated transcript fails", async () => {
    fakeDictation.active = false;
    const { onSubmitInput } = renderComposer();
    const input = screen.getByRole("textbox");
    typeComposerText(input, "typed before");
    fireEvent.click(screen.getByRole("button", { name: "start-dictation" }));
    fireEvent.click(screen.getByRole("button", { name: "send" }));

    await act(async () => fakeDictation.finish?.("failed"));
    expect(onSubmitInput).not.toHaveBeenCalled();
    expect(input).toHaveTextContent("typed before");
  });

  it("submits on unmodified Enter on the desktop PWA composer", async () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    const { onSubmitInput } = renderComposer();
    const input = screen.getByRole("textbox");
    typeComposerText(input, "Ship it from desktop");
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalledWith("Ship it from desktop", [
        { kind: "text", content: "Ship it from desktop" },
      ]);
    });
  });

  it("keeps unmodified Enter as a newline on the compact PWA composer", async () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );
    const { onSubmitInput } = renderComposer();
    const input = screen.getByRole("textbox");
    typeComposerText(input, "Keep writing");
    const event = createEvent.keyDown(input, { key: "Enter" });
    fireEvent(input, event);

    expect(event.defaultPrevented).toBe(false);
    expect(onSubmitInput).not.toHaveBeenCalled();
    expect(input).toHaveTextContent("Keep writing");
  });

  it("preserves an unsent draft when the composer unmounts and restores it on remount", async () => {
    const { unmount } = renderComposer();

    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("half-written thought"));
    fireEvent.input(input);

    unmount();

    expect(useAppStore.getState().threadDraftContents[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "half-written thought" },
    ]);

    renderComposer();

    await waitFor(() => {
      expect(screen.getByRole("textbox").textContent).toContain("half-written thought");
    });
    // Active drafts retain their checkpoint until cleared or submitted.
    expect(useAppStore.getState().threadDraftContents[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "half-written thought" },
    ]);
  });

  it("appends rapid queued inputs to an existing draft as separate blocks", async () => {
    const { onSubmitInput } = renderComposer();
    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("existing draft"));
    fireEvent.input(input);

    act(() => {
      const inbox = useComposerInputInbox.getState();
      inbox.enqueue(guiThread.id, [{ kind: "text", content: "first note" }]);
      inbox.enqueue(guiThread.id, [{ kind: "text", content: "second note" }]);
    });

    fireEvent.click(screen.getByText("send"));
    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalledWith("existing draft\n\nfirst note\n\nsecond note", [
        { kind: "text", content: "existing draft\n\nfirst note\n\nsecond note" },
      ]);
    });
  });

  it("a reverted prompt overwrites an existing draft", async () => {
    const { onSubmitInput } = renderComposer();
    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("existing draft"));
    fireEvent.input(input);

    act(() => {
      useRevertedPromptStore
        .getState()
        .restore(guiThread.id, [{ kind: "text", text: "reverted prompt" }]);
    });

    fireEvent.click(screen.getByText("send"));
    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalledWith("reverted prompt", [
        { kind: "text", content: "reverted prompt" },
      ]);
    });
  });

  it("restores attachments with their MIME type for resend", async () => {
    const { onSubmitInput } = renderComposer();

    act(() => {
      useRevertedPromptStore.getState().restore(guiThread.id, [
        { kind: "text", text: "see this" },
        {
          kind: "image",
          path: "C:\\tmp\\shot",
          mimeType: "image/png",
          dataUrl: "",
          source: "attachment",
        },
      ]);
    });

    fireEvent.click(screen.getByText("send"));
    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalledWith("see this", [
        { kind: "attachment", path: "C:\\tmp\\shot", mimeType: "image/png" },
        { kind: "text", content: "see this" },
      ]);
    });
  });

  it("restores inline skill references as executable skill chips", async () => {
    const thread = {
      ...guiThread,
      slashCommands: [
        {
          id: "review",
          label: "Review",
          section: "skills" as const,
          skillName: "review",
          skillInvocation: "/skill:review",
          skillPath: "/skills/review/SKILL.md",
          skillProvider: "Example",
          skillScope: "project" as const,
        },
      ],
    };
    const { onSubmitInput } = renderComposer({ thread });
    act(() => {
      useRevertedPromptStore.getState().restore(thread.id, [
        { kind: "text", text: "Please " },
        { kind: "skill", name: "review", invocation: "Use the review skill." },
      ]);
    });
    await waitFor(() =>
      expect(useRevertedPromptStore.getState().byThread[thread.id]).toBeUndefined(),
    );
    fireEvent.click(screen.getByText("send"));
    await waitFor(() =>
      expect(onSubmitInput).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining([
          expect.objectContaining({
            kind: "skill",
            name: "review",
            path: "/skills/review/SKILL.md",
            invocation: "/skill:review",
          }),
        ]),
      ),
    );
  });

  it("waits for skill discovery before consuming a reverted prompt", async () => {
    const skillState = vi.spyOn(skills, "useSkillSlashCommandState").mockReturnValue({
      commands: [],
      resolved: false,
    });
    try {
      const { rerender, onSubmitInput } = renderComposer();
      typeComposerText(screen.getByRole("textbox"), "existing draft");
      act(() => {
        useRevertedPromptStore.getState().restore(guiThread.id, [
          { kind: "text", text: "Please " },
          { kind: "skill", name: "review", invocation: "/review", pluginId: "review-plugin" },
        ]);
      });

      expect(screen.getByRole("textbox")).toHaveTextContent("existing draft");
      expect(useRevertedPromptStore.getState().byThread[guiThread.id]).toBeDefined();
      expect(onSubmitInput).not.toHaveBeenCalled();

      skillState.mockReturnValue({
        resolved: true,
        commands: [
          {
            id: "review",
            label: "Review",
            section: "skills",
            skillName: "review",
            skillInvocation: "/skill:review",
            skillPath: "/skills/review/SKILL.md",
            skillProvider: "Example",
            skillScope: "project",
            pluginId: "review-plugin",
          },
        ],
      });
      rerender(composerElement({ onSubmitInput }));

      await waitFor(() =>
        expect(useRevertedPromptStore.getState().byThread[guiThread.id]).toBeUndefined(),
      );
      expect(screen.getByRole("textbox")).not.toHaveTextContent("existing draft");
      fireEvent.click(screen.getByText("send"));
      await waitFor(() =>
        expect(onSubmitInput).toHaveBeenCalledWith(expect.any(String), [
          { kind: "text", content: "Please " },
          {
            kind: "skill",
            name: "review",
            invocation: "/skill:review",
            path: "/skills/review/SKILL.md",
            provider: "Example",
            scope: "project",
            pluginId: "review-plugin",
          },
        ]),
      );
    } finally {
      skillState.mockRestore();
    }
  });

  it("preserves a reverted prompt and its attachment when switching away and back", async () => {
    const { rerender, onSubmitInput } = renderComposer();
    act(() => {
      useRevertedPromptStore.getState().restore(guiThread.id, [
        { kind: "text", text: "reverted draft" },
        {
          kind: "image",
          path: "C:\\attachments\\reverted.png",
          mimeType: "image/png",
          dataUrl: "",
          source: "attachment",
        },
      ]);
    });
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveTextContent("reverted draft"));
    expect(screen.getByAltText("reverted.png")).toBeInTheDocument();
    expect(useRevertedPromptStore.getState().byThread[guiThread.id]).toBeUndefined();

    rerender(composerElement({ thread: secondGuiThread, onSubmitInput }));
    expect(screen.getByRole("textbox")).not.toHaveTextContent("reverted draft");
    expect(screen.queryByAltText("reverted.png")).not.toBeInTheDocument();
    expect(useAppStore.getState().threadDraftContents[guiThread.id]).toEqual({
      segments: [{ kind: "text", content: "reverted draft" }],
      attachments: [
        {
          id: expect.any(String),
          path: "C:\\attachments\\reverted.png",
          name: "reverted.png",
          mimeType: "image/png",
          isImage: true,
        },
      ],
    });
    expect(onSubmitInput).not.toHaveBeenCalled();

    rerender(composerElement({ onSubmitInput }));
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveTextContent("reverted draft"));
    expect(screen.getByAltText("reverted.png")).toHaveAttribute(
      "src",
      "poracode-local://local/C:/attachments/reverted.png?thumb=32",
    );
    expect(useAppStore.getState().threadDraftContents[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "reverted draft" },
    ]);
    fireEvent.click(screen.getByText("send"));
    await waitFor(() =>
      expect(onSubmitInput).toHaveBeenCalledWith("reverted draft", [
        { kind: "attachment", path: "C:\\attachments\\reverted.png", mimeType: "image/png" },
        { kind: "text", content: "reverted draft" },
      ]),
    );
  });

  it.each([
    { action: "undo", keys: ["z"], prompt: "draft a", image: "a.png", otherImage: "b.png" },
    { action: "redo", keys: ["z", "y"], prompt: "prompt b", image: "b.png", otherImage: "a.png" },
  ])(
    "sends the text and image of the same draft after a revert and $action",
    async ({ keys, prompt, image, otherImage }) => {
      useAppStore.setState({
        threadDraftContents: {
          [guiThread.id]: {
            segments: [{ kind: "text", content: "draft a" }],
            attachments: [
              {
                id: "draft-a-image",
                path: "C:\\attachments\\a.png",
                name: "a.png",
                mimeType: "image/png",
                isImage: true,
              },
            ],
          },
        },
      });
      const { onSubmitInput } = renderComposer();
      const input = screen.getByRole("textbox");
      await waitFor(() => expect(input).toHaveTextContent("draft a"));

      act(() => {
        useRevertedPromptStore.getState().restore(guiThread.id, [
          { kind: "text", text: "prompt b" },
          {
            kind: "image",
            path: "C:\\attachments\\b.png",
            mimeType: "image/png",
            dataUrl: "",
            source: "attachment",
          },
        ]);
      });
      await waitFor(() => expect(input).toHaveTextContent("prompt b"));
      expect(screen.getByAltText("b.png")).toBeInTheDocument();

      for (const key of keys) fireEvent.keyDown(input, { key, ctrlKey: true });
      expect(input).toHaveTextContent(prompt);
      expect(screen.getByAltText(image)).toBeInTheDocument();
      expect(screen.queryByAltText(otherImage)).not.toBeInTheDocument();

      fireEvent.click(screen.getByText("send"));
      await waitFor(() =>
        expect(onSubmitInput).toHaveBeenCalledWith(prompt, [
          { kind: "attachment", path: `C:\\attachments\\${image}`, mimeType: "image/png" },
          { kind: "text", content: prompt },
        ]),
      );
    },
  );

  it("keeps a reverted prompt until its target thread is shown", async () => {
    const { rerender } = renderComposer();
    act(() => {
      useRevertedPromptStore
        .getState()
        .restore(secondGuiThread.id, [{ kind: "text", text: "retry this" }]);
    });
    expect(screen.getByRole("textbox")).not.toHaveTextContent("retry this");
    rerender(composerElement({ thread: secondGuiThread }));
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveTextContent("retry this"));
    expect(useRevertedPromptStore.getState().byThread[secondGuiThread.id]).toBeUndefined();
  });

  it("leaves queued input untouched until its target thread is shown", async () => {
    const { rerender } = renderComposer();

    act(() => {
      useComposerInputInbox
        .getState()
        .enqueue(secondGuiThread.id, [{ kind: "text", content: "second thread only" }]);
    });

    expect(screen.getByRole("textbox")).not.toHaveTextContent("second thread only");
    expect(useComposerInputInbox.getState().itemsByComposer[secondGuiThread.id]).toBeDefined();

    rerender(
      composerElement({
        thread: secondGuiThread,
        onSubmitInput: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toHaveTextContent("second thread only");
    });
    expect(useComposerInputInbox.getState().itemsByComposer[secondGuiThread.id]).toBeUndefined();
  });

  it("drains a worktree-scoped note only when a matching thread opens", async () => {
    const worktreeThread = {
      ...guiThread,
      id: "thread-worktree",
      worktreePath: "C:\\repo\\review",
    };
    const inboxKey = worktreeComposerInboxKey(
      worktreeThread.projectId,
      worktreeThread.worktreePath,
    );
    useComposerInputInbox
      .getState()
      .enqueue(inboxKey, [{ kind: "text", content: "worktree note" }]);

    renderComposer({ thread: worktreeThread });

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toHaveTextContent("worktree note");
    });
    expect(useComposerInputInbox.getState().itemsByComposer[inboxKey]).toBeUndefined();
  });

  it("keeps queued input until an in-flight submit finishes", async () => {
    let finishSubmit!: () => void;
    const onSubmitInput = vi.fn<(prompt: string, segments?: unknown) => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          finishSubmit = resolve;
        }),
    );
    renderComposer({ onSubmitInput });
    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("send this"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalled();
    });

    act(() => {
      useComposerInputInbox
        .getState()
        .enqueue(guiThread.id, [{ kind: "text", content: "next prompt note" }]);
    });

    expect(useComposerInputInbox.getState().itemsByComposer[guiThread.id]).toBeDefined();
    expect(input).not.toHaveTextContent("next prompt note");

    await act(async () => finishSubmit());
    await waitFor(() => {
      expect(input).toHaveTextContent("next prompt note");
    });
    expect(useComposerInputInbox.getState().itemsByComposer[guiThread.id]).toBeUndefined();
  });

  describe("canvas prompts in a CLI thread", () => {
    const area = {
      file: new File([new Uint8Array([1])], "page-edited.png", { type: "image/png" }),
      prompt: "Make this bigger",
    };
    function attachArea(before?: () => void) {
      const composer = renderComposer({
        thread: terminalThread,
        agentStatus: claudeTerminalStatus,
      });
      before?.();
      const target = renderHook(() => useCurrentComposerImageTarget(terminalThread.id)).result;
      act(() => target.current?.([area]));
      return composer;
    }
    beforeEach(() => {
      stageCanvasAreas.mockReset();
    });
    afterEach(() => useSharedSettings.setState({ cliPickerTarget: "ask" }));

    it("go to the terminal when browser picks do", async () => {
      stageCanvasAreas.mockResolvedValue(undefined);
      useSharedSettings.setState({ cliPickerTarget: "terminal" });
      attachArea();
      await waitFor(() => expect(stageCanvasAreas).toHaveBeenCalledWith(terminalThread, [area]));
      expect(screen.queryByRole("button", { name: "Remove Image 1.png" })).toBeNull();
    });

    it("land in the composer when the terminal cannot take them", async () => {
      stageCanvasAreas.mockRejectedValue(new Error("not ready"));
      useSharedSettings.setState({ cliPickerTarget: "terminal" });
      attachArea();
      expect(await screen.findByRole("button", { name: "Remove Image 1.png" })).toBeInTheDocument();
      expect(screen.getByText("Make this bigger")).toBeInTheDocument();
    });

    it("wait for their own thread when it is no longer shown", async () => {
      let fail!: (error: Error) => void;
      stageCanvasAreas.mockReturnValue(new Promise((_, reject) => (fail = reject)));
      useSharedSettings.setState({ cliPickerTarget: "terminal" });
      const { rerender } = attachArea();
      const other = { ...terminalThread, id: "thread-other" };
      rerender(composerElement({ thread: other, agentStatus: claudeTerminalStatus }));
      await act(async () => fail(new Error("exited")));
      expect(screen.queryByText("Make this bigger")).toBeNull();
      useSharedSettings.setState({ cliPickerTarget: "composer" });
      rerender(composerElement({ thread: terminalThread, agentStatus: claudeTerminalStatus }));
      expect(await screen.findByText("Make this bigger")).toBeInTheDocument();
    });

    it("that waited for a collapsed composer go to the terminal too", async () => {
      stageCanvasAreas.mockResolvedValue(undefined);
      useSharedSettings.setState({ collapseTerminalComposer: true });
      deliverComposerImages(terminalThread.id, [area]);
      renderComposer({ thread: terminalThread, agentStatus: claudeTerminalStatus });
      await waitFor(() => expect(stageCanvasAreas).toHaveBeenCalledOnce());
      useSharedSettings.setState({ collapseTerminalComposer: false });
    });

    it("by default go to the terminal only while the composer is collapsed", async () => {
      stageCanvasAreas.mockResolvedValue(undefined);
      const { unmount } = attachArea();
      expect(await screen.findByText("Make this bigger")).toBeInTheDocument();
      expect(stageCanvasAreas).not.toHaveBeenCalled();
      unmount();
      useAppStore.getState().clearThreadDraftContent(terminalThread.id);
      attachArea(() => fireEvent.click(screen.getByRole("button", { name: "Collapse composer" })));
      await waitFor(() => expect(stageCanvasAreas).toHaveBeenCalledOnce());
    });

    it("go to the composer when that is where picks go", async () => {
      useSharedSettings.setState({ cliPickerTarget: "composer" });
      attachArea();
      expect(await screen.findByText("Make this bigger")).toBeInTheDocument();
      expect(stageCanvasAreas).not.toHaveBeenCalled();
    });
  });

  it("takes an image edited in the lightbox, but not while a submit is in flight", async () => {
    let finishSubmit!: () => void;
    const onSubmitInput = vi.fn<(prompt: string, segments?: unknown) => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          finishSubmit = resolve;
        }),
    );
    renderComposer({ onSubmitInput });
    const target = renderHook(() => useCurrentComposerImageTarget(guiThread.id)).result;
    const file = new File([new Uint8Array([1])], "mockup-edited.png", { type: "image/png" });
    act(() => target.current?.([{ file }]));
    expect(await screen.findByRole("button", { name: "Remove Image 1.png" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByText("send")).toHaveAttribute("data-submit-disabled", "false"),
    );

    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalled());
    expect(target.current).toBeUndefined();
    await act(async () => finishSubmit());
    await waitFor(() => expect(target.current).toBeDefined());
  });

  it.each([
    ["the send button", "Make this bigger", () => fireEvent.click(screen.getByText("send"))],
    [
      "Enter",
      "Make this bigger",
      () => fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" }),
    ],
    ["the send button", undefined, () => fireEvent.click(screen.getByText("send"))],
  ])("sends an image without typed text once with %s (prompt: %s)", async (_, prompt, send) => {
    const { onSubmitInput } = renderComposer();
    const target = renderHook(() => useCurrentComposerImageTarget(guiThread.id)).result;
    const file = new File([new Uint8Array([1])], "page-edited.png", { type: "image/png" });
    act(() => target.current?.([{ file, ...(prompt ? { prompt } : {}) }]));
    await screen.findByRole("button", { name: "Remove Image 1.png" });
    await waitFor(() =>
      expect(screen.getByText("send")).toHaveAttribute("data-submit-disabled", "false"),
    );

    send();
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalledTimes(1));
    expect(onSubmitInput.mock.calls[0]?.[1]).not.toContainEqual({ kind: "text", content: "" });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remove Image 1.png" })).toBeNull(),
    );
  });

  it("sends only the canvas prompt again after a failed send", async () => {
    const onSubmitInput = vi
      .fn<(prompt: string, segments?: unknown) => Promise<void>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    renderComposer({ onSubmitInput });
    const target = renderHook(() => useCurrentComposerImageTarget(guiThread.id)).result;
    const file = new File([new Uint8Array([1])], "page-edited.png", { type: "image/png" });
    act(() => target.current?.([{ file, prompt: "Make this bigger" }]));
    const ready = () =>
      waitFor(() =>
        expect(screen.getByText("send")).toHaveAttribute("data-submit-disabled", "false"),
      );
    await ready();
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalledTimes(1));
    await screen.findByRole("button", { name: "Remove Image 1.png" });
    await ready();
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalledTimes(2));
    expect(onSubmitInput.mock.calls[1]?.[1]).toEqual([
      expect.objectContaining({ kind: "attachment" }),
      {
        kind: "text",
        content: "\n\nCanvas area 1 of 1 (the last attached image):\nMake this bigger\n",
      },
    ]);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remove Image 1.png" })).toBeNull(),
    );
  });

  it("runs a typed app command and keeps the attached canvas prompt", async () => {
    const { onSubmitInput } = renderComposer();
    const target = renderHook(() => useCurrentComposerImageTarget(guiThread.id)).result;
    const file = new File([new Uint8Array([1])], "page-edited.png", { type: "image/png" });
    act(() => target.current?.([{ file, prompt: "Make this bigger" }]));
    await waitFor(() =>
      expect(screen.getByText("send")).toHaveAttribute("data-submit-disabled", "false"),
    );
    const editor = screen.getByRole("textbox");
    editor.textContent = "/plan";
    fireEvent.input(editor);
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(editor.textContent).toBe(""));
    expect(onSubmitInput).not.toHaveBeenCalled();
    expect(screen.getByText("Make this bigger")).toBeInTheDocument();
  });

  it("does not send a plain image on Enter while the editor is empty", async () => {
    const { onSubmitInput } = renderComposer();
    const target = renderHook(() => useCurrentComposerImageTarget(guiThread.id)).result;
    const file = new File([new Uint8Array([1])], "photo.png", { type: "image/png" });
    act(() => target.current?.([{ file }]));
    await waitFor(() =>
      expect(screen.getByText("send")).toHaveAttribute("data-submit-disabled", "false"),
    );
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await act(async () => {});
    expect(onSubmitInput).not.toHaveBeenCalled();
  });

  it("switches drafts without remounting the primary GUI composer shell", async () => {
    useAppStore.setState({
      threadDraftContents: {
        [secondGuiThread.id]: {
          segments: [{ kind: "text", content: "second thread draft" }],
          attachments: [],
        },
      },
    });
    const { rerender } = renderComposer();
    const firstInput = screen.getByRole("textbox");
    firstInput.appendChild(document.createTextNode("first thread draft"));
    fireEvent.input(firstInput);

    rerender(
      composerElement({
        thread: secondGuiThread,
        onSubmitInput: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toHaveTextContent("second thread draft");
    });
    expect(screen.getByRole("textbox")).toBe(firstInput);
    expect(useAppStore.getState().threadDraftContents[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "first thread draft" },
    ]);
    expect(useAppStore.getState().threadDraftContents[secondGuiThread.id]?.segments).toEqual([
      { kind: "text", content: "second thread draft" },
    ]);
  });

  it("restores an unsent image attachment preview after switching threads", async () => {
    // jsdom does not implement object URLs.
    const createObjectURL = vi.fn<(source: File) => string>(() => "blob:app/pasted-1");
    const revokeObjectURL = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    try {
      const { rerender } = renderComposer({});
      const input = screen.getByRole("textbox");
      pasteImageFile(
        input,
        new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" }),
      );

      // The just-pasted image previews from its local object URL.
      const pastedThumb = await screen.findByAltText("Image 1.png");
      expect(pastedThumb).toHaveAttribute("src", "blob:app/pasted-1");
      typeComposerText(input, "unsent note");

      // Switch to another thread: the composer shell stays mounted, saves the
      // draft, then clears the attachments (revoking the object URL) for the
      // next thread.
      rerender(composerElement({ thread: secondGuiThread }));

      const savedDraft = useAppStore.getState().threadDraftContents[guiThread.id];
      expect(savedDraft?.attachments).toHaveLength(1);
      // The stashed draft must not reference the ephemeral object URL — the
      // reset path revokes it as part of clearing the composer.
      expect(savedDraft?.attachments[0]).not.toHaveProperty("previewUrl");
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");

      // Switching back restores the attachment; its preview renders from the
      // durable saved file instead of the revoked object URL.
      rerender(composerElement({}));
      await waitFor(() => {
        expect(screen.getByAltText("Image 1.png")).toHaveAttribute("src", "blob:app/pasted-1");
      });
      expect(screen.getByRole("textbox")).toHaveTextContent("unsent note");
    } finally {
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("preserves a pending client import with the origin draft when switching threads", async () => {
    const createObjectURL = vi.fn<() => string>(() => "blob:app/pasted-1");
    const revokeObjectURL = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    let finishRead!: (value: ArrayBuffer) => void;
    const file = new File([new Uint8Array([1, 255])], "clipboard.png", { type: "image/png" });
    vi.spyOn(file, "arrayBuffer").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    try {
      const { rerender } = renderComposer();
      pasteImageFile(screen.getByRole("textbox"), file);
      await waitFor(() => expect(finishRead).toBeTypeOf("function"));
      rerender(composerElement({ thread: secondGuiThread }));
      const draft = useAppStore.getState().threadDraftContents[guiThread.id];
      expect(draft?.attachments).toHaveLength(1);
      const path = draft!.attachments[0]!.path;
      expect(isClientDraftAsset(path)).toBe(true);
      await act(async () => finishRead(new Uint8Array([1, 255]).buffer));
      expect(screen.queryByAltText("Image 1.png")).toBeNull();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
      const asset = await readClientDraftAsset(path);
      expect(new Uint8Array(await asset.blob.arrayBuffer())).toEqual(new Uint8Array([1, 255]));
      await composerDraftStorage()?.flushRequired();
      expect(
        createComposerDraftStorage(localStorage, window).load("thread")[guiThread.id]
          ?.attachments[0]?.path,
      ).toBe(path);
    } finally {
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  describe("asynchronous file picks", () => {
    function deferredPicker() {
      const resolvers: Array<(paths: string[] | null) => void> = [];
      const pickFiles = vi.fn<() => Promise<string[] | null>>(
        () =>
          new Promise((resolve) => {
            resolvers.push(resolve);
          }),
      );
      return { pickFiles, resolvers };
    }

    function startPick() {
      const props = composerAddMenuSpy.mock.lastCall?.[0] as { onPickFiles?: () => void };
      act(() => props.onPickFiles?.());
    }

    async function finishPick(
      resolve: ((paths: string[] | null) => void) | undefined,
      paths: string[] | null = ["C:\\attachments\\thread-gui-idle\\private-A.txt"],
    ) {
      expect(resolve).toBeTypeOf("function");
      await act(async () => {
        resolve?.(paths);
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    it("attaches a file picked in the same thread", async () => {
      const { pickFiles, resolvers } = deferredPicker();
      renderComposer({ pickFiles });
      startPick();
      await finishPick(resolvers[0]);
      expect(screen.getByText("private-A.txt")).toBeInTheDocument();
    });

    it("settles a file pick before handing the draft to another window", async () => {
      const { pickFiles, resolvers } = deferredPicker();
      renderComposer({ pickFiles });
      startPick();
      let flushed = false;
      const handoff = flushThreadWindowDraft(guiThread.id).then(() => {
        flushed = true;
      });
      await Promise.resolve();
      expect(flushed).toBe(false);

      await finishPick(resolvers[0]);
      await handoff;
      const received = createComposerDraftStorage(localStorage, window).load("thread")[
        guiThread.id
      ];
      expect(received?.attachments.map((file) => file.name)).toEqual(["private-A.txt"]);
    });

    it("imports dropped files into the thread they were dropped on", async () => {
      const resolvers: Array<(paths: string[]) => void> = [];
      const importFiles = vi.fn<(files: readonly File[]) => Promise<string[]>>(
        () =>
          new Promise((resolve) => {
            resolvers.push(resolve);
          }),
      );
      const { rerender } = renderComposer({ importFiles });
      fireEvent.click(screen.getByText("drop-files"));
      expect(importFiles.mock.calls[0]?.[0].map((file) => file.name)).toEqual(["dropped.txt"]);
      rerender(composerElement({ thread: secondGuiThread, importFiles }));
      await act(async () => {
        resolvers[0]?.(["C:\\attachments\\thread-gui-idle\\dropped.txt"]);
        await Promise.resolve();
      });

      expect(screen.queryByText("dropped.txt")).toBeNull();
      expect(
        useAppStore.getState().threadDraftContents[guiThread.id]?.attachments.map((a) => a.name),
      ).toEqual(["dropped.txt"]);
    });

    it("keeps an upload that finishes after switching threads out of the new thread", async () => {
      const { pickFiles, resolvers } = deferredPicker();
      const { rerender } = renderComposer({ pickFiles });
      startPick();
      rerender(composerElement({ thread: secondGuiThread, pickFiles }));
      await finishPick(resolvers[0]);

      expect(screen.queryByText("private-A.txt")).toBeNull();
      expect(useAppStore.getState().threadDraftContents[secondGuiThread.id]).toBeUndefined();
      expect(
        useAppStore.getState().threadDraftContents[guiThread.id]?.attachments.map((a) => a.name),
      ).toEqual(["private-A.txt"]);

      // The file reappears with the thread it was picked for.
      rerender(composerElement({ pickFiles }));
      expect(await screen.findByText("private-A.txt")).toBeInTheDocument();
    });

    it("attaches to the originating thread when the user returns before the upload finishes", async () => {
      const { pickFiles, resolvers } = deferredPicker();
      const { rerender } = renderComposer({ pickFiles });
      startPick();
      rerender(composerElement({ thread: secondGuiThread, pickFiles }));
      rerender(composerElement({ pickFiles }));
      await finishPick(resolvers[0]);

      expect(screen.getByText("private-A.txt")).toBeInTheDocument();
      expect(
        useAppStore.getState().threadDraftContents[guiThread.id]?.attachments.map((a) => a.name),
      ).toEqual(["private-A.txt"]);

      rerender(composerElement({ thread: secondGuiThread, pickFiles }));
      expect(screen.queryByText("private-A.txt")).toBeNull();
    });

    it("persists concurrent late picks with the origin draft and preserves the active draft", async () => {
      const originDraft: DraftContent = {
        segments: [{ kind: "text", content: "origin note" }],
        attachments: [
          {
            id: "existing",
            path: "C:\\attachments\\existing.txt",
            name: "existing.txt",
            isImage: false,
            mimeType: "text/plain",
          },
        ],
      };
      const activeDraft: DraftContent = {
        segments: [{ kind: "text", content: "active note" }],
        attachments: [],
      };
      useAppStore.getState().saveThreadDraftContent(guiThread.id, originDraft);
      useAppStore.getState().saveThreadDraftContent(secondGuiThread.id, activeDraft);
      const { pickFiles, resolvers } = deferredPicker();
      const { rerender } = renderComposer({ pickFiles });
      expect(screen.getByText("existing.txt")).toBeInTheDocument();
      startPick();
      startPick();
      expect(pickFiles).toHaveBeenCalledTimes(2);
      rerender(composerElement({ thread: secondGuiThread, pickFiles }));
      await finishPick(resolvers[1], ["C:\\attachments\\private-B.txt"]);
      await finishPick(resolvers[0]);

      const savedDraft = useAppStore.getState().threadDraftContents[guiThread.id];
      expect(savedDraft?.segments).toEqual(originDraft.segments);
      expect(savedDraft?.attachments[0]).toEqual(originDraft.attachments[0]);
      expect(savedDraft?.attachments.map(({ name }) => name)).toEqual([
        "existing.txt",
        "private-B.txt",
        "private-A.txt",
      ]);
      expect(useAppStore.getState().threadDraftContents[secondGuiThread.id]).toEqual(activeDraft);
      expect(screen.getByRole("textbox")).toHaveTextContent("active note");
      expect(screen.queryByText("private-A.txt")).toBeNull();
      expect(screen.queryByText("private-B.txt")).toBeNull();

      await composerDraftStorage()?.flushRequired();
      const reloadedDrafts = createComposerDraftStorage(localStorage, window).load("thread");
      expect(reloadedDrafts[guiThread.id]).toEqual(savedDraft);
      expect(reloadedDrafts[secondGuiThread.id]).toEqual(activeDraft);
      await act(() => useAppStore.setState({ threadDraftContents: reloadedDrafts }));
      rerender(composerElement({ pickFiles }));
      expect(screen.getByRole("textbox")).toHaveTextContent("origin note");
      for (const name of ["existing.txt", "private-A.txt", "private-B.txt"]) {
        expect(screen.getByText(name)).toBeInTheDocument();
      }
    });

    it.each([
      { label: "cancelled", paths: null },
      { label: "empty", paths: [] },
    ])("does not create a late draft for a $label pick", async ({ paths }) => {
      const { pickFiles, resolvers } = deferredPicker();
      const { rerender } = renderComposer({ pickFiles });
      startPick();
      expect(pickFiles).toHaveBeenCalledTimes(1);
      rerender(composerElement({ thread: secondGuiThread, pickFiles }));
      await finishPick(resolvers[0], paths);
      composerDraftStorage()?.flush();

      expect(useAppStore.getState().threadDraftContents).toEqual({});
      expect(createComposerDraftStorage(localStorage, window).load("thread")).toEqual({});
    });

    it("saves an upload that finishes after the composer unmounts to its thread draft", async () => {
      const { pickFiles, resolvers } = deferredPicker();
      const { unmount } = renderComposer({ pickFiles });
      startPick();
      unmount();
      await finishPick(resolvers[0]);

      expect(
        useAppStore.getState().threadDraftContents[guiThread.id]?.attachments.map((a) => a.name),
      ).toEqual(["private-A.txt"]);
    });
  });

  it("focuses the reused composer when the desktop switches threads", async () => {
    const { rerender } = renderComposer();
    const input = screen.getByRole("textbox");
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    outsideButton.focus();
    expect(outsideButton).toHaveFocus();

    act(() => {
      useAppStore.getState().requestComposerFocus(secondGuiThread.id);
    });
    rerender(
      composerElement({
        thread: secondGuiThread,
        onSubmitInput: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      }),
    );

    await waitFor(() => expect(input).toHaveFocus());
    outsideButton.remove();
  });

  it("does not focus a reused composer without an explicit request", () => {
    const { rerender } = renderComposer();
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    outsideButton.focus();

    rerender(
      composerElement({
        thread: secondGuiThread,
        onSubmitInput: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      }),
    );

    expect(outsideButton).toHaveFocus();
    outsideButton.remove();
  });

  it("defers an explicit focus request while the terminal composer is collapsed", async () => {
    useSharedSettings.setState({ collapseTerminalComposer: true });
    renderComposer({ thread: terminalThread, agentStatus: claudeTerminalStatus });
    const input = screen.getByRole("textbox", { hidden: true });
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    outsideButton.focus();

    act(() => {
      useAppStore.getState().requestComposerFocus(terminalThread.id);
    });
    expect(input).not.toHaveFocus();
    expect(useAppStore.getState().pendingComposerFocusThreadId).toBe(terminalThread.id);

    fireEvent.click(screen.getByRole("button", { name: "Show composer" }));

    await waitFor(() => {
      expect(input).toHaveFocus();
      expect(useAppStore.getState().pendingComposerFocusThreadId).toBeNull();
    });
    outsideButton.remove();
  });

  it("drops an explicit focus request on compact touch surfaces instead of focusing", async () => {
    bridgeMock.isCompactClientSurface.mockReturnValue(true);
    renderComposer();
    const input = screen.getByRole("textbox");
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    outsideButton.focus();

    act(() => {
      useAppStore.getState().requestComposerFocus(guiThread.id);
    });

    // The compact dock owns focus via the guarded tap choreography; a deferred
    // raw focus() would land mid keyboard-rise and iOS pans the page for it.
    await waitFor(() => {
      expect(useAppStore.getState().pendingComposerFocusThreadId).toBeNull();
    });
    expect(input).not.toHaveFocus();
    expect(outsideButton).toHaveFocus();
    outsideButton.remove();
  });

  it("lets desktop PWA input opt into autofocus without enabling it for touch", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    const { unmount } = renderComposer({ autoFocusComposer: false });
    expect(screen.getByRole("textbox")).not.toHaveFocus();
    unmount();

    renderComposer({ autoFocusComposer: true });
    expect(screen.getByRole("textbox")).toHaveFocus();
  });

  it("does not let an older thread's failed submit overwrite the reused composer", async () => {
    let rejectSubmit: ((reason: Error) => void) | undefined;
    const onSubmitInput = vi.fn<(prompt: string, segments?: unknown) => Promise<void>>(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );
    const { rerender } = renderComposer({ onSubmitInput });
    const firstInput = screen.getByRole("textbox");
    firstInput.appendChild(document.createTextNode("send from first"));
    fireEvent.input(firstInput);
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalledOnce());

    rerender(composerElement({ thread: secondGuiThread, onSubmitInput }));
    const secondInput = screen.getByRole("textbox");
    secondInput.appendChild(document.createTextNode("keep in second"));
    fireEvent.input(secondInput);
    await act(async () => {
      rejectSubmit?.(new Error("send failed"));
      await Promise.resolve();
    });

    expect(secondInput).toHaveTextContent("keep in second");
    expect(useAppStore.getState().threadDraftContents[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "send from first" },
    ]);
  });

  it("checkpoints an active GUI draft before unmount and removes it after sending", async () => {
    const { onSubmitInput } = renderComposer();
    typeComposerText(screen.getByRole("textbox"), "reload 日本語");
    window.dispatchEvent(new Event("pagehide"));
    expect(composerDraftStorage()?.load("thread")[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "reload 日本語" },
    ]);
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalled());
    await waitFor(() => {
      composerDraftStorage()?.flush();
      expect(composerDraftStorage()?.load("thread")[guiThread.id]).toBeUndefined();
    });
  });

  it("does not leave a draft behind once the message is sent", async () => {
    const { unmount, onSubmitInput } = renderComposer();

    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("ship it"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));

    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalledWith("ship it", [{ kind: "text", content: "ship it" }]);
    });

    unmount();

    // Delivery can finish after unmount. Its durable acknowledgment clears the draft.
    await waitFor(() =>
      expect(useAppStore.getState().threadDraftContents[guiThread.id]).toBeUndefined(),
    );
  });

  describe("prompt recall", () => {
    function seedPrompts(threadId: string, contents: CanonicalContentBlock[][]) {
      const items = contents.map((content, index) => ({
        id: `user-${index}`,
        type: "user_message" as const,
        state: "completed" as const,
        streams: {},
        payload: { content },
      }));
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: items.map((item) => item.id) },
        runtimeItemsByIdByThread: {
          [threadId]: Object.fromEntries(items.map((item) => [item.id, item])),
        },
      });
    }

    function seedTextPrompts(threadId: string, texts: string[]) {
      seedPrompts(
        threadId,
        texts.map((text) => [{ kind: "text", text }]),
      );
    }

    function press(editor: HTMLElement, key: "ArrowUp" | "ArrowDown") {
      fireEvent.keyDown(editor, { key });
    }

    it("steps through the thread's prompts with Up and Down from an empty composer", () => {
      seedTextPrompts(guiThread.id, ["first", "second"]);
      renderComposer();
      const input = screen.getByRole("textbox");

      press(input, "ArrowUp");
      expect(input.textContent).toBe("second");
      press(input, "ArrowUp");
      expect(input.textContent).toBe("first");
      press(input, "ArrowDown");
      expect(input.textContent).toBe("second");
      press(input, "ArrowDown");
      expect(input.textContent).toBe("");
    });

    it("leaves Up to the caret when the composer has a draft", () => {
      seedTextPrompts(guiThread.id, ["sent before"]);
      renderComposer();
      const input = screen.getByRole("textbox");
      typeComposerText(input, "half-written");

      press(input, "ArrowUp");

      expect(input.textContent).toBe("half-written");
    });

    it("stops browsing once the recalled prompt is edited", () => {
      seedTextPrompts(guiThread.id, ["first", "second"]);
      renderComposer();
      const input = screen.getByRole("textbox");

      press(input, "ArrowUp");
      typeComposerText(input, "second, edited");
      press(input, "ArrowUp");

      expect(input.textContent).toBe("second, edited");
    });

    it("moves through a multi-line prompt before stepping to the next one", () => {
      seedTextPrompts(guiThread.id, ["older", "line one\nline two"]);
      renderComposer();
      const input = screen.getByRole("textbox");

      press(input, "ArrowUp");
      expect(input.textContent).toBe("line oneline two");
      // The caret lands on the first line, so Down belongs to the editor.
      press(input, "ArrowDown");
      expect(input.textContent).toBe("line oneline two");
      press(input, "ArrowUp");
      expect(input.textContent).toBe("older");
    });

    it("restores a recalled prompt's attachments for resend", async () => {
      seedPrompts(guiThread.id, [
        [
          { kind: "text", text: "see this" },
          {
            kind: "image",
            path: "C:\\tmp\\shot",
            mimeType: "image/png",
            dataUrl: "",
            source: "attachment",
          },
        ],
      ]);
      const { onSubmitInput } = renderComposer();

      press(screen.getByRole("textbox"), "ArrowUp");
      fireEvent.click(screen.getByText("send"));

      await waitFor(() => {
        expect(onSubmitInput).toHaveBeenCalledWith("see this", [
          { kind: "attachment", path: "C:\\tmp\\shot", mimeType: "image/png" },
          { kind: "text", content: "see this" },
        ]);
      });
    });

    it("keeps its place when a new prompt lands while browsing", () => {
      seedTextPrompts(guiThread.id, ["first", "second"]);
      renderComposer();
      const input = screen.getByRole("textbox");

      press(input, "ArrowUp");
      act(() => seedTextPrompts(guiThread.id, ["first", "second", "queued follow-up"]));
      press(input, "ArrowUp");

      expect(input.textContent).toBe("first");
    });

    it("leaves the arrows to terminal threads", () => {
      seedTextPrompts(terminalThread.id, ["sent before"]);
      renderComposer({ thread: terminalThread, agentStatus: claudeTerminalStatus });
      const input = screen.getByRole("textbox");

      press(input, "ArrowUp");

      expect(input.textContent).toBe("");
    });

    it("ends browsing when the user leaves the thread", () => {
      seedTextPrompts(guiThread.id, ["first", "second"]);
      const { rerender } = renderComposer();
      const input = screen.getByRole("textbox");

      press(input, "ArrowUp");
      rerender(composerElement({ thread: secondGuiThread }));
      rerender(composerElement());
      press(screen.getByRole("textbox"), "ArrowUp");

      expect(screen.getByRole("textbox").textContent).toBe("second");
    });
  });

  it("retires an in-flight terminal draft only after acceptance, including after unmount", async () => {
    // Terminal threads clear the composer only after the send resolves, so the
    // checkpoint must skip saving while a submit is in flight.
    let resolveSubmit: (() => void) | undefined;
    const onSubmitInput = vi.fn<(prompt: string, segments?: unknown) => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const { unmount } = renderComposer({
      thread: terminalThread,
      agentStatus: claudeTerminalStatus,
      onSubmitInput,
    });

    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("terminal message"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));

    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalledWith("terminal message", [
        { kind: "text", content: "terminal message" },
      ]);
    });

    // Keep the captured draft and outbox until the host acknowledges it.
    expect(await listClientSubmissions()).toEqual([
      expect.objectContaining({ state: "dispatching" }),
    ]);
    unmount();
    expect(useAppStore.getState().threadDraftContents[terminalThread.id]?.segments).toEqual([
      { kind: "text", content: "terminal message" },
    ]);

    await act(async () => {
      resolveSubmit?.();
      await Promise.resolve();
    });
  });

  it("defers a terminal thread's draft restore until the composer mounts after launching", async () => {
    useAppStore.setState({
      threadDraftContents: {
        [terminalThread.id]: {
          segments: [{ kind: "text", content: "resume me" }],
          attachments: [],
        },
      },
    });

    const { rerender } = render(
      composerElement({
        thread: { ...terminalThread, status: "launching" },
        agentStatus: claudeTerminalStatus,
      }),
    );

    // While launching, the terminal composer (and its editor) is not rendered,
    // so the draft must be left intact rather than silently consumed.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(useAppStore.getState().threadDraftContents[terminalThread.id]).toBeDefined();

    // Same instance leaves launching → editor mounts → draft restores + consumes.
    rerender(composerElement({ thread: terminalThread, agentStatus: claudeTerminalStatus }));

    await waitFor(() => {
      expect(screen.getByRole("textbox").textContent).toContain("resume me");
    });
    expect(useAppStore.getState().threadDraftContents[terminalThread.id]?.segments).toEqual([
      { kind: "text", content: "resume me" },
    ]);
  });

  it("clears the GUI ACP composer after preserving the direct send", async () => {
    let resolveSubmit: (() => void) | undefined;
    const onSubmitInput = vi.fn<(prompt: string, segments?: unknown) => Promise<void>>(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    render(
      <ThreadComposerSection
        threadId={guiThread.id}
        fallbackThread={guiThread}
        agentStatus={codexGuiStatus}
        projectLocation={{
          kind: "windows",
          path: "C:\\repo",
        }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        onSubmitInput={onSubmitInput}
        onTodoDockCollapsedChange={() => undefined}
      />,
    );

    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("slow send"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));

    expect(input.textContent).toBe("slow send");
    await waitFor(() => expect(input.textContent).toBe(""));
    expect(await listClientSubmissions()).toEqual([
      expect.objectContaining({ state: "dispatching" }),
    ]);
    await waitFor(() => {
      expect(onSubmitInput).toHaveBeenCalledWith("slow send", [
        { kind: "text", content: "slow send" },
      ]);
    });

    await act(async () => {
      resolveSubmit?.();
      await Promise.resolve();
    });
  });

  it("reports active-thread send failures and restores the GUI composer", async () => {
    const onSubmitInput = vi
      .fn<(prompt: string, segments?: unknown) => Promise<void>>()
      .mockRejectedValue(new Error("send failed"));

    renderComposer({ onSubmitInput });

    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("retry me"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));

    await waitFor(() => {
      expect(toastDangerSpy).toHaveBeenCalledWith("send failed");
    });
    expect(screen.getByRole("textbox")).toHaveTextContent("retry me");
  });

  it("restores a pasted image preview from its saved path when a GUI send fails", async () => {
    // jsdom does not implement object URLs.
    const createObjectURL = vi.fn<(source: File) => string>(() => "blob:app/pasted-1");
    const revokeObjectURL = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const onSubmitInput = vi
      .fn<(prompt: string, segments?: unknown) => Promise<void>>()
      .mockRejectedValue(new Error("send failed"));
    try {
      renderComposer({ onSubmitInput });
      const input = screen.getByRole("textbox");
      pasteImageFile(
        input,
        new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" }),
      );
      await screen.findByAltText("Image 1.png");
      typeComposerText(input, "with a note");
      await waitFor(() =>
        expect(screen.getByText("send")).toHaveAttribute("data-submit-disabled", "false"),
      );
      fireEvent.click(screen.getByText("send"));

      await waitFor(() => {
        expect(toastDangerSpy).toHaveBeenCalledWith("send failed");
      });
      // The pre-send clear revoked the pasted bytes' object URL, so the
      // restored attachment must render from the durable saved file.
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
      expect(await screen.findByAltText("Image 1.png")).toHaveAttribute("src", "blob:app/pasted-1");
    } finally {
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("stashes a failed send attachment when switching threads before rejection", async () => {
    // jsdom does not implement object URLs.
    const createObjectURL = vi.fn<(source: File) => string>(() => "blob:app/pasted-1");
    const revokeObjectURL = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    let rejectSubmit: ((error: Error) => void) | undefined;
    const onSubmitInput = vi.fn<(prompt: string, segments?: unknown) => Promise<void>>(
      () =>
        new Promise<void>((_, reject) => {
          rejectSubmit = reject;
        }),
    );
    try {
      const { rerender } = renderComposer({ onSubmitInput });
      const input = screen.getByRole("textbox");
      pasteImageFile(
        input,
        new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" }),
      );
      await screen.findByAltText("Image 1.png");
      typeComposerText(input, "with a note");
      await waitFor(() =>
        expect(screen.getByText("send")).toHaveAttribute("data-submit-disabled", "false"),
      );
      fireEvent.click(screen.getByText("send"));
      await waitFor(() => expect(onSubmitInput).toHaveBeenCalled());

      rerender(composerElement({ thread: secondGuiThread, onSubmitInput }));
      await act(async () => {
        rejectSubmit?.(new Error("send failed"));
        await Promise.resolve();
      });
      await waitFor(() => expect(toastDangerSpy).toHaveBeenCalledWith("send failed"));

      const savedDraft = useAppStore.getState().threadDraftContents[guiThread.id];
      expect(savedDraft?.attachments).toHaveLength(1);
      expect(savedDraft?.attachments[0]).not.toHaveProperty("previewUrl");
      expect(isClientDraftAsset(savedDraft!.attachments[0]!.path)).toBe(true);
      composerDraftStorage()?.flush();
      expect(composerDraftStorage()?.load("thread")[guiThread.id]).toEqual(savedDraft);
    } finally {
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("counts a pending steer after it is successfully staged", async () => {
    renderComposer({
      thread: { ...guiThread, status: "working", attention: "working" },
    });

    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("change direction"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));

    await waitFor(() => {
      expect(bridgeMock.setPendingSteer).toHaveBeenCalledWith({
        threadId: guiThread.id,
        prompt: "change direction",
        segments: [{ kind: "text", content: "change direction" }],
        config: guiThread.config,
      });
    });
    expect(analytics.captureThreadPromptSubmitted).toHaveBeenCalledWith(
      expect.objectContaining({ id: guiThread.id }),
      "change direction",
      [{ kind: "text", content: "change direction" }],
      "pending_steer",
    );
    expect(useAppStore.getState().pendingSteerByThreadId[guiThread.id]).toBeUndefined();
    expect(screen.queryByText("Pending steer")).toBeNull();
  });

  it("queues a working thread's message and attachments when Queue is the default", async () => {
    useSharedSettings.setState({ followUpBehavior: "queue" });
    renderComposer({ thread: { ...guiThread, status: "working", attention: "working" } });
    act(() =>
      useRevertedPromptStore.getState().restore(guiThread.id, [
        { kind: "text", text: "do this next" },
        {
          kind: "image",
          path: "C:\\attachments\\shot.png",
          mimeType: "image/png",
          dataUrl: "",
          source: "attachment",
        },
      ]),
    );
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await waitFor(() =>
      expect(bridgeMock.queueThreadFollowUp).toHaveBeenCalledWith({
        threadId: guiThread.id,
        prompt: "do this next",
        config: guiThread.config,
        segments: [
          { kind: "attachment", path: "C:\\attachments\\shot.png", mimeType: "image/png" },
          { kind: "text", content: "do this next" },
        ],
      }),
    );
    expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
    expect(bridgeMock.interruptThread).not.toHaveBeenCalled();
  });

  describe("surface client context", () => {
    const clientContext = {
      browserFocus: { activeTab: { tabId: 8, title: "Docs", url: "https://docs.test/" } },
    };

    function renderWithContext(thread: Thread) {
      const capture = vi.fn<TurnClientContextCapture>(async () => clientContext);
      render(
        <TurnClientContextSource value={capture}>
          {composerElement({ thread })}
        </TurnClientContextSource>,
      );
      return capture;
    }

    it("captures once at submit and sends it with an ordinary message", async () => {
      const capture = renderWithContext(guiThread);
      const editor = screen.getByRole("textbox");
      typeComposerText(editor, "explain this page");
      fireEvent.click(screen.getByText("send"));
      expect(capture).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(runtimeActions.submitThreadInput).toHaveBeenCalledWith(
          guiThread.id,
          "explain this page",
          [{ kind: "text", content: "explain this page" }],
          { clientContext },
        ),
      );
    });

    it("retains it with a staged steer", async () => {
      renderWithContext({ ...guiThread, status: "working", attention: "working" });
      typeComposerText(screen.getByRole("textbox"), "change direction");
      fireEvent.click(screen.getByText("send"));
      await waitFor(() =>
        expect(bridgeMock.setPendingSteer).toHaveBeenCalledWith({
          threadId: guiThread.id,
          prompt: "change direction",
          segments: [{ kind: "text", content: "change direction" }],
          config: guiThread.config,
          clientContext,
        }),
      );
    });

    it("retains it with a queued follow-up", async () => {
      useSharedSettings.setState({ followUpBehavior: "queue" });
      renderWithContext({ ...guiThread, status: "working", attention: "working" });
      typeComposerText(screen.getByRole("textbox"), "after this");
      fireEvent.click(screen.getByText("send"));
      await waitFor(() =>
        expect(bridgeMock.queueThreadFollowUp).toHaveBeenCalledWith({
          threadId: guiThread.id,
          prompt: "after this",
          config: guiThread.config,
          segments: [{ kind: "text", content: "after this" }],
          clientContext,
        }),
      );
    });

    it("sends no context from a surface that provides none", async () => {
      render(composerElement({ thread: guiThread }));
      typeComposerText(screen.getByRole("textbox"), "desktop send");
      fireEvent.click(screen.getByText("send"));
      await waitFor(() => expect(runtimeActions.submitThreadInput).toHaveBeenCalled());
      expect(runtimeActions.submitThreadInput.mock.calls.at(-1)).toEqual([
        guiThread.id,
        "desktop send",
        [{ kind: "text", content: "desktop send" }],
        { clientContext: undefined },
      ]);
    });
  });

  it.each([
    ["steer", "ctrlKey"],
    ["steer", "metaKey"],
    ["queue", "ctrlKey"],
    ["queue", "metaKey"],
  ] as const)(
    "uses the opposite of %s for %s+Enter without changing the default",
    async (behavior, modifier) => {
      useSharedSettings.setState({ followUpBehavior: behavior });
      renderComposer({ thread: { ...guiThread, status: "working", attention: "working" } });
      const editor = screen.getByRole("textbox");
      typeComposerText(editor, "one-time override");
      fireEvent.keyDown(editor, { key: "Enter", [modifier]: true });
      const expected =
        behavior === "steer" ? bridgeMock.queueThreadFollowUp : bridgeMock.setPendingSteer;
      const unused =
        behavior === "steer" ? bridgeMock.setPendingSteer : bridgeMock.queueThreadFollowUp;
      await waitFor(() =>
        expect(expected).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: guiThread.id,
            prompt: "one-time override",
          }),
        ),
      );
      expect(unused).not.toHaveBeenCalled();
      expect(useSharedSettings.getState().followUpBehavior).toBe(behavior);
    },
  );

  it("leaves a pending approval open when queueing a follow-up", async () => {
    useSharedSettings.setState({ followUpBehavior: "queue" });
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "approval-before-queue",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: { summary: "Run first" },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });
    const { onSubmitInput } = renderComposer({
      thread: { ...guiThread, status: "needs_approval" },
    });
    typeComposerText(screen.getByRole("textbox"), "after this approval");
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(bridgeMock.queueThreadFollowUp).toHaveBeenCalled());
    expect(runtimeActions.resolveThreadServerRequest).not.toHaveBeenCalled();
    expect(onSubmitInput).not.toHaveBeenCalled();
    expect(useAppStore.getState().runtimeRequestsByThread[guiThread.id]).toHaveLength(1);
  });

  it("uses the follow-up override while slash autocomplete is open", async () => {
    renderComposer({
      thread: {
        ...guiThread,
        status: "working",
        slashCommands: [{ id: "review", label: "Review code", section: "skills" }],
      },
    });
    const editor = screen.getByRole("textbox");
    typeComposerText(editor, "/rev");
    expect(await screen.findByRole("option", { name: /review/i })).toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    await waitFor(() =>
      expect(bridgeMock.queueThreadFollowUp).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: "/rev" }),
      ),
    );
    expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
  });

  it("restores the draft if the queue request fails", async () => {
    useSharedSettings.setState({ followUpBehavior: "queue" });
    bridgeMock.queueThreadFollowUp.mockRejectedValueOnce(new Error("Queue unavailable"));
    renderComposer({ thread: { ...guiThread, status: "working" } });
    typeComposerText(screen.getByRole("textbox"), "keep this message");
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(toastDangerSpy).toHaveBeenCalledWith("Queue unavailable"));
    expect(screen.getByRole("textbox")).toHaveTextContent("keep this message");
    expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
  });

  it.each(["steer", "queue"] as const)(
    "retires the recovery copy once the host accepts a %s",
    async (behavior) => {
      useSharedSettings.setState({ followUpBehavior: behavior });
      const deliver =
        behavior === "steer" ? bridgeMock.setPendingSteer : bridgeMock.queueThreadFollowUp;
      let inFlight: unknown;
      deliver.mockImplementationOnce(async () => {
        inFlight = await listClientSubmissions();
      });
      const { unmount } = renderComposer({
        thread: { ...guiThread, status: "working", attention: "working" },
      });
      typeComposerText(screen.getByRole("textbox"), "handled by the host");
      fireEvent.click(screen.getByText("send"));
      await waitFor(() =>
        expect(deliver).toHaveBeenCalledWith(
          expect.objectContaining({ prompt: "handled by the host" }),
        ),
      );
      await waitFor(async () => expect(await listClientSubmissions()).toEqual([]));
      expect(inFlight).toEqual([expect.objectContaining({ state: "dispatching" })]);
      expect(screen.queryByRole("button", { name: "Discard saved copy" })).toBeNull();
      expect(screen.getByRole("textbox").textContent).toBe("");
      unmount();
      expect(useAppStore.getState().threadDraftContents[guiThread.id]).toBeUndefined();
      renderComposer({ thread: { ...guiThread, status: "working", attention: "working" } });
      expect(screen.getByRole("textbox").textContent).toBe("");
      expect(screen.queryByRole("button", { name: "Restore a copy" })).toBeNull();
      expect(toastDangerSpy).not.toHaveBeenCalled();
    },
  );

  // Sends, then leaves the thread and returns while delivery is still pending.
  async function sendThenReturnMidDelivery(remount: boolean) {
    let settle!: (error?: Error) => void;
    const onSubmitInput = vi.fn<(prompt: string, segments?: unknown) => Promise<void>>(
      () =>
        new Promise<void>((resolve, reject) => {
          settle = (error) => (error ? reject(error) : resolve());
        }),
    );
    const view = renderComposer({ onSubmitInput });
    typeComposerText(screen.getByRole("textbox"), "follow up");
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalled());
    const listed = vi.spyOn(clientDraftDatabase, "listClientSubmissionsForDraft");
    if (remount) {
      view.unmount();
      renderComposer({ thread: secondGuiThread, onSubmitInput }).unmount();
      renderComposer({ onSubmitInput });
    } else {
      view.rerender(composerElement({ thread: secondGuiThread, onSubmitInput }));
      view.rerender(composerElement({ thread: guiThread, onSubmitInput }));
    }
    await waitFor(() => expect(listed).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(listed.mock.results.map((result) => result.value));
    });
    listed.mockRestore();
    return { settle: (error?: Error) => act(async () => settle(error)), rerender: view.rerender };
  }

  it.each([false, true])(
    "neither restores nor offers to recover a send in flight on return, then stays empty once accepted (remount: %s)",
    async (remount) => {
      const { settle } = await sendThenReturnMidDelivery(remount);
      expect(screen.getByRole("textbox").textContent).toBe("");
      expect(screen.queryByRole("button", { name: "Restore a copy" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Discard saved copy" })).toBeNull();

      await settle();
      await waitFor(async () => expect(await listClientSubmissions()).toEqual([]));
      await waitFor(() =>
        expect(useAppStore.getState().threadDraftContents[guiThread.id]).toBeUndefined(),
      );
      expect(screen.getByRole("textbox").textContent).toBe("");
      expect(screen.queryByRole("button", { name: "Discard saved copy" })).toBeNull();
      expect(toastDangerSpy).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "puts a send that fails after returning back into the composer without a recovery notice (remount: %s)",
    async (remount) => {
      const { settle } = await sendThenReturnMidDelivery(remount);
      expect(screen.getByRole("textbox").textContent).toBe("");

      await settle(new Error("send failed"));
      await waitFor(() => expect(toastDangerSpy).toHaveBeenCalledWith("send failed"));
      await waitFor(() => expect(screen.getByRole("textbox")).toHaveTextContent("follow up"));
      await waitFor(async () => expect(await listClientSubmissions()).toEqual([]));
      expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Discard saved copy" })).toBeNull();
    },
  );

  it.each([false, true])(
    "keeps an unconfirmed send out of the composer after returning and offers a copy (remount: %s)",
    async (remount) => {
      const { settle } = await sendThenReturnMidDelivery(remount);

      await settle(new RemoteClientError("Uncertain", 409, "command_outcome_uncertain"));
      expect(await screen.findByRole("button", { name: "Restore a copy" })).toBeVisible();
      expect(screen.getByRole("textbox").textContent).toBe("");
      expect(await listClientSubmissions()).toEqual([
        expect.objectContaining({ state: "uncertain" }),
      ]);
    },
  );

  it("does not restore a send that fails after leaving its thread again into the other thread", async () => {
    const { settle, rerender } = await sendThenReturnMidDelivery(false);
    rerender(composerElement({ thread: secondGuiThread }));

    await settle(new Error("send failed"));
    await waitFor(() => expect(toastDangerSpy).toHaveBeenCalledWith("send failed"));
    await waitFor(async () => expect(await listClientSubmissions()).toEqual([]));
    expect(screen.getByRole("textbox").textContent).toBe("");
    expect(useAppStore.getState().threadDraftContents[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "follow up" },
    ]);

    rerender(composerElement({ thread: guiThread }));
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveTextContent("follow up"));
  });

  it("keeps text typed while waiting for a send and leaves the failed send recoverable", async () => {
    const { settle } = await sendThenReturnMidDelivery(false);
    typeComposerText(screen.getByRole("textbox"), "typed meanwhile");
    // The earlier send still owns this composer, so a second one cannot start.
    expect(screen.getByText("send")).toHaveAttribute("data-submit-disabled", "true");

    await settle(new Error("send failed"));
    await waitFor(() => expect(toastDangerSpy).toHaveBeenCalledWith("send failed"));
    expect(await screen.findByRole("button", { name: "Restore" })).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveTextContent("typed meanwhile");
    expect(screen.getByRole("textbox")).not.toHaveTextContent("follow up");
  });

  it.each([
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ])(
    "does not apply GUI follow-up shortcuts to IME confirmation (isComposing=$isComposing, keyCode=$keyCode)",
    async (compositionFlags) => {
      renderComposer({ thread: { ...guiThread, status: "working" } });
      const editor = screen.getByRole("textbox");
      typeComposerText(editor, "unfinished input");
      for (const modifier of ["ctrlKey", "metaKey"] as const) {
        const confirmation = keyDownAt(
          editor,
          {
            key: "Enter",
            [modifier]: true,
            ...compositionFlags,
          },
          100,
        );
        fireEvent(editor, confirmation);
        const replay = keyDownAt(editor, { key: "Enter", [modifier]: true, keyCode: 13 }, 100);
        fireEvent(editor, replay);
        await act(async () => Promise.resolve());
        expect(confirmation.defaultPrevented).toBe(false);
        expect(replay.defaultPrevented).toBe(true);
        expect(bridgeMock.queueThreadFollowUp).not.toHaveBeenCalled();
        expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
        expect(editor).toHaveTextContent("unfinished input");
      }

      const nextPress = keyDownAt(editor, { key: "Enter", ctrlKey: true, keyCode: 13 }, 101);
      fireEvent(editor, nextPress);
      await waitFor(() =>
        expect(bridgeMock.queueThreadFollowUp).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ prompt: "unfinished input" }),
        ),
      );
      expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
    },
  );

  it("keeps the ordinary placeholder and submit path after a live GUI turn error", async () => {
    const { onSubmitInput } = renderComposer({ thread: { ...guiThread, status: "error" } });
    const editor = screen.getByRole("textbox");
    expect(editor).toHaveAttribute(
      "aria-placeholder",
      `Ask ${codexGuiStatus.label} anything about this workspace`,
    );
    typeComposerText(editor, "try another turn");
    fireEvent.click(screen.getByText("send"));
    await waitFor(() =>
      expect(onSubmitInput).toHaveBeenCalledExactlyOnceWith("try another turn", [
        { kind: "text", content: "try another turn" },
      ]),
    );
    expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
    expect(bridgeMock.queueThreadFollowUp).not.toHaveBeenCalled();
    expect(
      screen.queryByText("This thread cannot be resumed. Start a new thread to continue."),
    ).toBeNull();
  });

  it.each([
    {
      description: "session with resume config",
      data: { sessionRef: guiThread.sessionRef, canResumeWithConfig: true },
    },
    {
      description: "session without resume config",
      data: { sessionRef: guiThread.sessionRef, canResumeWithConfig: false },
    },
    {
      description: "configuration-only resume",
      data: { sessionRef: undefined, canResumeWithConfig: true },
    },
  ])(
    "accepts a follow-up for a resumable inactive GUI thread: $description",
    async ({ data: resume }) => {
      const { onSubmitInput } = renderComposer({
        thread: { ...guiThread, status: "inactive", ...resume },
      });
      const editor = screen.getByRole("textbox");
      expect(editor).toHaveAttribute("contenteditable", "true");
      expect(editor).not.toHaveAttribute("aria-describedby");
      expect(editor).toHaveAttribute(
        "aria-placeholder",
        `Ask ${codexGuiStatus.label} anything about this workspace`,
      );
      expect(
        screen.queryByText("This thread cannot be resumed. Start a new thread to continue."),
      ).toBeNull();
      typeComposerText(editor, "follow up after restart");
      fireEvent.keyDown(editor, { key: "Enter" });
      await waitFor(() =>
        expect(onSubmitInput).toHaveBeenCalledExactlyOnceWith("follow up after restart", [
          { kind: "text", content: "follow up after restart" },
        ]),
      );
    },
  );

  it("shows the non-resumable warning once and describes the disabled composer", () => {
    renderComposer({
      thread: {
        ...guiThread,
        status: "inactive",
        sessionRef: undefined,
        canResumeWithConfig: false,
      },
    });
    const editor = screen.getByRole("textbox");
    expect(editor).toHaveAttribute("contenteditable", "false");
    expect(editor).toHaveAttribute("aria-placeholder", "");
    expect(editor).toHaveAttribute("data-placeholder", "");
    const notice = screen.getByText(
      "This thread cannot be resumed. Start a new thread to continue.",
    );
    expect(notice).toHaveAttribute("role", "status");
    expect(screen.getByTestId("thread-composer")).toContainElement(notice);
    expect(notice.closest("section")).toHaveAttribute("data-placement", "composer");
    expect(editor).toHaveAttribute("aria-describedby", notice.id);
    expect(editor).toHaveAccessibleDescription(notice.textContent);
  });

  it.each([
    { compact: false, hasDraft: false },
    { compact: false, hasDraft: true },
    { compact: true, hasDraft: false },
    { compact: true, hasDraft: true },
  ])(
    "keeps one inactive explanation visible without changing the draft: %j",
    async ({ compact, hasDraft }) => {
      setCompactLayout(compact);
      const thread = {
        ...guiThread,
        status: "inactive" as const,
        sessionRef: undefined,
        canResumeWithConfig: false,
      };
      const draft = {
        segments: hasDraft ? [{ kind: "text" as const, content: "unsent follow up" }] : [],
        attachments: [],
      };
      const history = { [thread.id]: ["original-message"] };
      useAppStore.setState({
        threads: [thread],
        threadDraftContents: { [thread.id]: draft },
        runtimeItemIdsByThread: history,
      });
      const { onSubmitInput, unmount } = renderComposer({ thread });
      const editor = screen.getByRole("textbox");
      expect(editor.textContent).toBe(hasDraft ? "unsent follow up" : "");
      expect(editor).toHaveAttribute("contenteditable", "false");
      const notice = screen.getByText(
        "This thread cannot be resumed. Start a new thread to continue.",
      );
      expect(notice).toHaveAttribute("role", "status");
      expect(notice.parentElement).toContainElement(screen.getByText("Warning"));
      expect(screen.getByTestId("thread-composer").contains(notice)).toBe(!compact);
      expect(notice.closest(".m-thread-action-docks") !== null).toBe(compact);
      expect(notice.closest("section")).toHaveAttribute("data-placement", "composer");
      expect(editor).toHaveAttribute("data-placeholder", "");
      expect(editor).toHaveAccessibleDescription(notice.textContent);
      expect(notice).toBeVisible();
      expect(notice).toHaveTextContent(
        "This thread cannot be resumed. Start a new thread to continue.",
      );
      expect(notice.closest('[aria-hidden="true"], [inert], .m-compose-bubble')).toBeNull();
      const dock = editor.closest(".m-thread-compose-dock");
      expect(dock !== null).toBe(compact);
      expect(dock?.hasAttribute("data-expanded") ?? false).toBe(false);
      if (compact) {
        fireEvent.click(
          within(dock as HTMLElement).getByRole("button", {
            name: "This thread cannot be resumed. Start a new thread to continue.",
          }),
        );
      }
      expect(dock?.hasAttribute("data-expanded") ?? false).toBe(false);
      expect(notice).toBeVisible();
      const expand = screen.getByRole("button", { name: "Expand warning" });
      const noticeId = notice.id;
      expect(expand).toHaveAttribute("aria-expanded", "false");
      expect(expand).toHaveAttribute("aria-controls", noticeId);
      fireEvent.click(expand);
      const expandedNotice = screen.getByText(
        "This thread cannot be resumed. Start a new thread to continue.",
      );
      expect(expandedNotice).toBeVisible();
      expect(screen.getByText("Warning").parentElement).not.toContainElement(expandedNotice);
      expect(expandedNotice.id).toBe(noticeId);
      expect(editor).toHaveAccessibleDescription(expandedNotice.textContent);
      const collapse = screen.getByRole("button", { name: "Collapse warning" });
      expect(collapse).toHaveAttribute("aria-expanded", "true");
      expect(collapse).toHaveAttribute("aria-controls", noticeId);
      expect(editor.textContent).toBe(hasDraft ? "unsent follow up" : "");
      expect(editor).toHaveAttribute("contenteditable", "false");
      expect(dock?.hasAttribute("data-expanded") ?? false).toBe(false);
      fireEvent.click(collapse);
      const collapsedNotice = screen.getByText(
        "This thread cannot be resumed. Start a new thread to continue.",
      );
      expect(collapsedNotice.id).toBe(noticeId);
      expect(screen.getByRole("button", { name: "Expand warning" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(editor).toHaveAttribute("data-placeholder", "");
      expect(editor).toHaveAccessibleDescription(collapsedNotice.textContent);
      fireEvent.keyDown(editor, { key: "Enter" });
      fireEvent.click(screen.getByText("send"));
      await act(async () => Promise.resolve());
      expect(onSubmitInput).not.toHaveBeenCalled();
      expect(bridgeMock.queueThreadFollowUp).not.toHaveBeenCalled();
      expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
      unmount();
      expect(useAppStore.getState().threadDraftContents[thread.id]).toEqual(
        hasDraft ? draft : undefined,
      );
      expect(useAppStore.getState().runtimeItemIdsByThread).toBe(history);
      expect(useAppStore.getState().threads[0]).toBe(thread);
    },
  );

  it.each([false, true])(
    "keeps inactive terminal input and placeholder unchanged (resumable: %s)",
    (resumable) => {
      renderComposer({
        thread: {
          ...terminalThread,
          status: "inactive",
          sessionRef: resumable ? guiThread.sessionRef : undefined,
          canResumeWithConfig: resumable,
        },
        agentStatus: claudeTerminalStatus,
      });
      expect(screen.getByRole("textbox")).toHaveAttribute("contenteditable", "false");
      expect(screen.getByRole("textbox")).toHaveAttribute("aria-placeholder", "Send a message...");
      expect(screen.getByRole("textbox")).not.toHaveAttribute("aria-describedby");
      expect(
        screen.queryByText("This thread cannot be resumed. Start a new thread to continue."),
      ).toBeNull();
    },
  );

  it("keeps authentication guidance ahead of inactive non-resumable guidance", () => {
    renderComposer({
      thread: {
        ...guiThread,
        status: "inactive",
        sessionRef: undefined,
        canResumeWithConfig: false,
      },
      agentStatus: { ...codexGuiStatus, authState: "missing" },
    });
    expect(screen.getByRole("textbox")).toHaveAttribute("contenteditable", "false");
    expect(screen.getByRole("textbox")).not.toHaveAttribute("aria-describedby");
    expect(
      screen.queryByText("This thread cannot be resumed. Start a new thread to continue."),
    ).toBeNull();
    expect(screen.getByText("Sign in required")).toBeInTheDocument();
  });

  it("keeps approval feedback ahead of inactive non-resumable guidance", () => {
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "inactive-approval",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: { summary: "Run first" },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });
    renderComposer({
      thread: {
        ...guiThread,
        status: "inactive",
        sessionRef: undefined,
        canResumeWithConfig: false,
      },
    });
    expect(screen.getByRole("textbox")).toHaveAttribute(
      "aria-placeholder",
      "Deny and tell the agent what to do differently…",
    );
    expect(screen.getByRole("textbox")).toHaveAttribute("contenteditable", "false");
    expect(screen.getByRole("textbox")).not.toHaveAttribute("aria-describedby");
    expect(screen.getByText("Run first")).toBeInTheDocument();
    expect(
      screen.queryByText("This thread cannot be resumed. Start a new thread to continue."),
    ).toBeNull();
  });

  it("does not send a resumable inactive GUI prompt while authentication is missing", async () => {
    const { onSubmitInput } = renderComposer({
      thread: { ...guiThread, status: "inactive" },
      agentStatus: { ...codexGuiStatus, authState: "missing" },
    });
    typeComposerText(screen.getByRole("textbox"), "keep until authenticated");
    fireEvent.click(screen.getByText("send"));
    await act(async () => Promise.resolve());
    expect(onSubmitInput).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveTextContent("keep until authenticated");
  });

  it("restores a recovery draft after a definite failure and permits explicit retry", async () => {
    const onSubmitInput = vi
      .fn<(prompt: string, segments?: unknown) => Promise<void>>()
      .mockRejectedValueOnce(new Error("reconnect failed"))
      .mockResolvedValueOnce(undefined);
    renderComposer({ thread: { ...guiThread, status: "inactive" }, onSubmitInput });
    typeComposerText(screen.getByRole("textbox"), "preserve this follow up");
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(toastDangerSpy).toHaveBeenCalledWith("reconnect failed"));
    expect(screen.getByRole("textbox")).toHaveTextContent("preserve this follow up");
    expect(useAppStore.getState().threadDraftContents[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "preserve this follow up" },
    ]);
    // The error toast precedes finally releasing the in-flight submission guard.
    await waitFor(() => expect(screen.getByText("send")).not.toBeDisabled());
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("textbox")).not.toHaveTextContent("preserve this follow up"),
    );
  });

  it("saves an uncertain recovery draft without restoring or automatically resending it", async () => {
    const onSubmitInput = vi
      .fn<(prompt: string, segments?: unknown) => Promise<void>>()
      .mockRejectedValueOnce(new RemoteClientError("Uncertain", 409, "command_outcome_uncertain"));
    renderComposer({ thread: { ...guiThread, status: "inactive" }, onSubmitInput });
    typeComposerText(screen.getByRole("textbox"), "do not duplicate this follow up");
    fireEvent.click(screen.getByText("send"));
    await waitFor(() => expect(onSubmitInput).toHaveBeenCalledTimes(1));
    await waitFor(async () =>
      expect(await listClientSubmissions()).toEqual([
        expect.objectContaining({ state: "uncertain" }),
      ]),
    );
    expect(useAppStore.getState().threadDraftContents[guiThread.id]?.segments).toEqual([
      { kind: "text", content: "do not duplicate this follow up" },
    ]);
    expect(screen.getByRole("textbox")).not.toHaveTextContent("do not duplicate this follow up");
    fireEvent.click(screen.getByText("send"));
    await act(async () => Promise.resolve());
    expect(onSubmitInput).toHaveBeenCalledTimes(1);
    expect(toastDangerSpy).not.toHaveBeenCalled();
  });

  it("does not submit or steer while a stored GUI session is reconnecting", async () => {
    useAppStore.setState({ connectingThreadIds: { [guiThread.id]: "connection-1" } });
    const onSubmitInput = vi
      .fn<(prompt: string, segments?: unknown) => Promise<void>>()
      .mockResolvedValue(undefined);
    renderComposer({ onSubmitInput });

    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("wait for connection"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));
    await act(async () => Promise.resolve());

    expect(onSubmitInput).not.toHaveBeenCalled();
    expect(bridgeMock.setPendingSteer).not.toHaveBeenCalled();
    expect(input).toHaveTextContent("wait for connection");
  });

  it("restores approval requests and composer text when auto-deny before submit fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    runtimeActions.resolveThreadServerRequest.mockRejectedValueOnce(new Error("deny failed"));
    const onSubmitInput = vi
      .fn<(prompt: string, segments?: unknown) => Promise<void>>()
      .mockResolvedValue(undefined);
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "approval-before-submit",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: { summary: "Run first" },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    renderComposer({ onSubmitInput });

    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("do this instead"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));

    await waitFor(() => {
      expect(toastDangerSpy).toHaveBeenCalledWith("deny failed");
    });
    expect(onSubmitInput).not.toHaveBeenCalled();
    expect(screen.getByText("Run first")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveTextContent("do this instead");
    expect(useAppStore.getState().runtimeRequestsByThread[guiThread.id]).toEqual([
      expect.objectContaining({ requestId: "approval-before-submit" }),
    ]);
    consoleError.mockRestore();
  });

  it("shows an auth row and blocks active-thread input when the agent needs login", () => {
    const onSubmitInput = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    render(
      <ThreadComposerSection
        threadId={guiThread.id}
        fallbackThread={guiThread}
        agentStatus={{ ...codexGuiStatus, authState: "missing", loginCommand: "codex login" }}
        projectLocation={{
          kind: "windows",
          path: "C:\\repo",
        }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        onSubmitInput={onSubmitInput}
        onTodoDockCollapsedChange={() => undefined}
      />,
    );

    expect(screen.getByText("Sign in required")).toBeInTheDocument();
    const input = screen.getByRole("textbox");
    input.appendChild(document.createTextNode("should not send"));
    fireEvent.input(input);
    fireEvent.click(screen.getByText("send"));

    expect(onSubmitInput).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "offers login for runtime auth failures despite cached authenticated detection (compact: %s)",
    async (compact) => {
      if (compact)
        vi.stubGlobal(
          "matchMedia",
          vi.fn((query: string) => ({
            media: query,
            matches: query === "(max-width: 767px)",
            onchange: null,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            addListener: () => undefined,
            removeListener: () => undefined,
            dispatchEvent: () => true,
          })),
        );
      const onDismissError = vi.fn<(id: string) => void>();
      const errors: ThreadErrorDockState[] = [
        { sourceItemId: "expired-auth", message: "Failed to authenticate" },
        { sourceItemId: "warning", message: "Please run /login soon", severity: "warning" },
        { sourceItemId: "network", message: "Request failed" },
      ];
      const options = {
        agentStatus: { ...codexGuiStatus, loginCommand: "codex login" },
        errorDockStates: errors,
        onDismissError,
      };
      const { rerender, onSubmitInput } = renderComposer(options);
      if (compact) fireEvent.click(screen.getByRole("button", { name: "Sign in required" }));
      expect(screen.getByRole("button", { name: "Login" })).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "Login" }));
      act(() => loginActions.runAgentLoginCommand.mock.calls.at(-1)?.[0].onCommandComplete?.(1));
      expect(onDismissError).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByRole("button", { name: "Login" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Login" }));
      act(() => loginActions.runAgentLoginCommand.mock.calls.at(-1)?.[0].onCommandComplete?.(0));
      expect(onDismissError.mock.calls).toEqual([["expired-auth"]]);

      rerender(composerElement({ ...options, errorDockStates: errors.slice(1), onSubmitInput }));
      await waitFor(() => expect(screen.queryByText("Sign in required")).not.toBeInTheDocument());
      typeComposerText(screen.getByRole("textbox"), "retry after login");
      fireEvent.click(screen.getByText("send"));
      await waitFor(() => expect(onSubmitInput).toHaveBeenCalled());
    },
  );

  it.each(["authenticated", "missing", "unknown"] as const)(
    "keeps retry governed by detection when a historical auth error reappears (%s)",
    async (authState) => {
      const { onSubmitInput } = renderComposer({
        agentStatus: { ...codexGuiStatus, authState, loginCommand: "codex login" },
        errorDockStates: [{ sourceItemId: "historical-auth", message: "Failed to authenticate" }],
      });
      expect(screen.getByRole("button", { name: "Login" })).toBeVisible();
      typeComposerText(screen.getByRole("textbox"), "retry after signing in elsewhere");
      fireEvent.click(screen.getByText("send"));
      await waitFor(() =>
        expect(onSubmitInput).toHaveBeenCalledTimes(authState === "authenticated" ? 1 : 0),
      );
    },
  );

  it.each(["authenticated", "missing"] as const)(
    "dismisses runtime auth failures only when an explicit refresh reports %s",
    async (authState) => {
      const onDismissError = vi.fn<(id: string) => void>();
      bridgeMock.refreshAgentStatuses.mockResolvedValueOnce({
        windows: [{ ...codexGuiStatus, authState }],
        wsl: [],
      });
      renderComposer({
        agentStatus: { ...codexGuiStatus, loginCommand: "codex login" },
        errorDockStates: [{ sourceItemId: "expired-auth", message: "Failed to authenticate" }],
        onDismissError,
      });
      fireEvent.click(screen.getByRole("button", { name: "Refresh Codex authentication" }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Refresh Codex authentication" })).toBeEnabled(),
      );
      expect(onDismissError.mock.calls).toEqual(
        authState === "authenticated" ? [["expired-auth"]] : [],
      );
    },
  );

  it("keeps the runtime auth failure when refresh only authenticates another presentation", async () => {
    const onDismissError = vi.fn<(id: string) => void>();
    bridgeMock.refreshAgentStatuses.mockResolvedValueOnce({
      windows: [{ ...codexGuiStatus, presentationAuthStates: { gui: "missing" } }],
      wsl: [],
    });
    renderComposer({
      errorDockStates: [{ sourceItemId: "expired-auth", message: "Failed to authenticate" }],
      onDismissError,
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh Codex authentication" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Refresh Codex authentication" })).toBeEnabled(),
    );
    expect(onDismissError).not.toHaveBeenCalled();
  });

  it("does not dismiss runtime auth failures from paired-host cached inventory", async () => {
    const original = useRemoteServersStore.getState();
    const originalProjects = useAppStore.getState().projects;
    const refreshServer = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const onDismissError = vi.fn<(id: string) => void>();
    useRemoteServersStore.setState({
      refreshServer,
      runtime: {
        "desktop-1": {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [codexGuiStatus],
            wsl: [],
            updatedAt: new Date().toISOString(),
          },
        },
      },
    });
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Paired repo",
          location: { kind: "posix", path: "/repo" },
          remoteServerId: "desktop-1",
          remoteId: "remote-project-1",
          createdAt: new Date().toISOString(),
        },
      ],
    });
    try {
      renderComposer({
        errorDockStates: [{ sourceItemId: "expired-auth", message: "Failed to authenticate" }],
        onDismissError,
      });
      fireEvent.click(screen.getByRole("button", { name: "Refresh Codex authentication" }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Refresh Codex authentication" })).toBeEnabled(),
      );
      expect(refreshServer).toHaveBeenCalledWith("desktop-1");
      expect(onDismissError).not.toHaveBeenCalled();
      expect(bridgeMock.refreshAgentStatuses).not.toHaveBeenCalled();
    } finally {
      useRemoteServersStore.setState({
        refreshServer: original.refreshServer,
        runtime: original.runtime,
      });
      useAppStore.setState({ projects: originalProjects });
    }
  });

  it("shows compact authentication as a key bubble that opens the sign-in card", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        media: query,
        matches: query === "(max-width: 767px)",
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    );

    renderComposer({
      agentStatus: { ...codexGuiStatus, authState: "missing", loginCommand: "codex login" },
    });

    const authBubble = screen.getByRole("button", { name: "Sign in required" });
    expect(authBubble.parentElement).toHaveClass("m-chip-row__trailing");
    expect(authBubble.parentElement?.lastElementChild).toBe(authBubble);
    expect(screen.queryByText("Codex: Run codex login before this thread can run.")).toBeNull();

    fireEvent.click(authBubble);

    expect(authBubble).toHaveAttribute("aria-expanded", "true");
    const description = screen.getByText("Codex: Run codex login before this thread can run.");
    expect(description).toBeVisible();
    expect(description).toHaveClass("line-clamp-2", "whitespace-normal");
    expect(description).not.toHaveClass("truncate");
    expect(description.parentElement).toHaveAttribute("data-stacked", "true");
    expect(screen.getByRole("button", { name: "Login" })).toBeVisible();
  });

  it("shows a concise command in the auth dock for wrapped WSL login", () => {
    render(
      <ThreadComposerSection
        threadId={guiThread.id}
        fallbackThread={guiThread}
        agentStatus={{
          ...codexGuiStatus,
          authState: "missing",
          loginCommand: "wsl.exe -d 'Ubuntu' --exec bash -l -i -c 'muse login'",
          loginCommandDisplay: "muse login",
        }}
        projectLocation={{ kind: "windows", path: "C:\\repo" }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        onSubmitInput={() => Promise.resolve()}
        onTodoDockCollapsedChange={() => undefined}
      />,
    );

    expect(
      screen.getByText("Codex: Run muse login before this thread can run."),
    ).toBeInTheDocument();
  });

  it("keeps remote auth docks actionable without desktop-only login controls", async () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    renderComposer({
      thread: terminalThread,
      agentStatus: {
        ...claudeTerminalStatus,
        authState: "missing",
        loginCommand: "claude login",
      },
    });

    expect(screen.getByText("Sign in required")).toBeInTheDocument();
    expect(
      screen.getByText("Claude: Sign in on the paired desktop, then refresh this status."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Login" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Refresh Claude authentication" }));

    await waitFor(() => {
      expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledTimes(1);
    });
  });

  it("refreshes the owning remote desktop after remote agent authentication", async () => {
    const refreshServer = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const originalRefreshServer = useRemoteServersStore.getState().refreshServer;
    useRemoteServersStore.setState({ refreshServer });
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Remote repo",
          location: { kind: "posix", path: "/repo", remoteServerId: "desktop-1" },
          remoteServerId: "desktop-1",
          remoteId: "remote-project-1",
          createdAt: new Date().toISOString(),
        },
      ],
    });

    renderComposer({
      thread: { ...terminalThread, remoteServerId: "desktop-1", remoteId: "remote-thread-1" },
      agentStatus: {
        ...claudeTerminalStatus,
        authState: "missing",
        loginCommand: "claude auth login",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Login" }));

    const onCommandComplete =
      loginActions.runAgentLoginCommand.mock.calls[0]?.[0].onCommandComplete;
    expect(onCommandComplete).toBeDefined();
    act(() => onCommandComplete?.(0));

    await waitFor(() => expect(refreshServer).toHaveBeenCalledWith("desktop-1"));
    expect(bridgeMock.refreshAgentStatuses).not.toHaveBeenCalled();
    useRemoteServersStore.setState({ refreshServer: originalRefreshServer });
  });

  it("disables desktop-local attachment drops in remote sessions", () => {
    renderComposer();
    expect(screen.getByTestId("attach-files-enabled")).toHaveTextContent("yes");

    bridgeMock.isRemoteSession.mockReturnValue(true);
    renderComposer();
    expect(screen.getAllByTestId("attach-files-enabled").at(-1)!).toHaveTextContent("no");
  });

  it("treats a thread on another host like a remote session for local-only affordances", () => {
    // A paired host's thread in the desktop client: not a browser client, yet
    // its files, PTY and voice frames are not on this machine.
    const pairedThread = { ...guiThread, remoteServerId: "desktop-1", remoteId: "host-thread" };
    renderComposer({ thread: pairedThread });
    expect(screen.getByTestId("attach-files-enabled")).toHaveTextContent("no");
  });

  it("shows runtime chrome for a terminal thread on another host", () => {
    const errorDockStates = [{ sourceItemId: "err-2", message: "Tool failed on the host." }];
    renderComposer({
      thread: { ...terminalThread, remoteServerId: "desktop-1", remoteId: "host-thread" },
      agentStatus: claudeTerminalStatus,
      errorDockStates,
    });
    expect(screen.getByText("Tool failed on the host.")).toBeInTheDocument();
  });

  it("shows generic error docks for remote terminal sessions only", () => {
    const errorDockStates = [{ sourceItemId: "err-1", message: "Tool failed remotely." }];
    const { unmount } = renderComposer({
      thread: terminalThread,
      agentStatus: claudeTerminalStatus,
      errorDockStates,
    });

    expect(screen.queryByText("Tool failed remotely.")).not.toBeInTheDocument();
    unmount();

    bridgeMock.isRemoteSession.mockReturnValue(true);
    renderComposer({
      thread: terminalThread,
      agentStatus: claudeTerminalStatus,
      errorDockStates,
    });

    expect(screen.getByText("Tool failed remotely.")).toBeInTheDocument();
  });

  it("keeps runtime approval requests actionable in remote terminal sessions", async () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    useAppStore.setState({
      runtimeRequestsByThread: {
        [terminalThread.id]: [
          {
            requestId: "terminal-approval",
            threadId: terminalThread.id,
            requestType: "command_execution_approval",
            payload: { summary: "Run mobile terminal command" },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    renderComposer({
      thread: terminalThread,
      agentStatus: claudeTerminalStatus,
    });

    expect(screen.getByText("Run mobile terminal command")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));

    await waitFor(() => {
      expect(runtimeActions.resolveThreadServerRequest).toHaveBeenCalledWith(terminalThread.id, {
        requestId: "terminal-approval",
        method: "requestPermission",
        response: { optionId: "allow" },
        analytics: {
          outcome: "accepted",
          requestType: "command_execution_approval",
        },
      });
    });
  });

  it("restores runtime approval requests when resolving fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    runtimeActions.resolveThreadServerRequest.mockRejectedValueOnce(new Error("approval failed"));
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "approval-fails",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: { summary: "Run fragile command" },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    renderComposer();

    fireEvent.click(screen.getByRole("button", { name: "Allow" }));

    await waitFor(() => {
      expect(toastDangerSpy).toHaveBeenCalledWith("approval failed");
    });
    expect(screen.getByText("Run fragile command")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
    expect(useAppStore.getState().runtimeRequestsByThread[guiThread.id]).toEqual([
      expect.objectContaining({ requestId: "approval-fails" }),
    ]);
    consoleError.mockRestore();
  });

  it("shows todo and goal chips in remote desktop terminal sessions only", () => {
    const terminalTodoDockState = {
      sourceItemId: "plan-1",
      itemState: "completed" as const,
      steps: [{ text: "Patch mobile runtime chrome", status: "pending" as const }],
      activeIndex: 0,
      sourceKind: "steps" as const,
    };
    const terminalGoalDockState = {
      sourceItemId: "goal-1",
      itemState: "completed" as const,
      objective: "No mobile dead ends",
      status: "active" as const,
      action: "set" as const,
    };
    const renderTerminalDocks = () =>
      render(
        <ThreadComposerSection
          threadId={terminalThread.id}
          fallbackThread={terminalThread}
          agentStatus={claudeTerminalStatus}
          projectLocation={{ kind: "windows", path: "C:\\repo" }}
          paneCount={1}
          terminalPaneRef={{ current: null }}
          todoDockCollapsed={false}
          docksPlacement="composer"
          todoDockState={terminalTodoDockState}
          goalDockState={terminalGoalDockState}
          errorDockStates={[]}
          onGoalDockDismiss={() => undefined}
          onDismissError={() => undefined}
          onSubmitInput={async () => undefined}
          onTodoDockCollapsedChange={() => undefined}
        />,
      );

    const { unmount } = renderTerminalDocks();
    expect(screen.queryByLabelText("Thread todo dock")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Thread goal dock")).not.toBeInTheDocument();
    unmount();

    bridgeMock.isRemoteSession.mockReturnValue(true);
    renderTerminalDocks();

    expect(screen.queryByLabelText("Thread todo dock")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Thread goal dock")).not.toBeInTheDocument();
    expect(document.querySelector('[data-dock-bubble="plan"]')).toHaveTextContent("0/1");
    expect(document.querySelector('[data-dock-bubble="goal"]')).toBeInTheDocument();
  });

  describe("empty-composer Stop after the foreground settles", () => {
    const liveItemId = "subagent-live";

    function seedLiveDelegatedAgent(threadId: string) {
      useAppStore.setState((state) => ({
        runtimeItemIdsByThread: { ...state.runtimeItemIdsByThread, [threadId]: [liveItemId] },
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: {
            [liveItemId]: {
              id: liveItemId,
              type: "tool_call",
              state: "started",
              payload: {
                name: "spawnAgent",
                status: "running",
                isSubAgent: true,
                args: { description: "review the diff" },
              },
              streams: {},
            },
          },
        },
        runtimeStructuralVersionByThread: {
          ...(state.runtimeStructuralVersionByThread ?? {}),
          [threadId]: ((state.runtimeStructuralVersionByThread ?? {})[threadId] ?? 0) + 1,
        },
      }));
    }

    it("keeps Stop for a settled turn with a live delegated agent and releases it after success", async () => {
      seedLiveDelegatedAgent(guiThread.id);
      renderComposer();

      fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
      await waitFor(() => expect(bridgeMock.interruptThread).toHaveBeenCalledTimes(1));
      expect(bridgeMock.interruptThread).toHaveBeenCalledWith({ threadId: guiThread.id });

      // The row stays idle, so only releasing the successful request can make
      // the still-live work stoppable again.
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Stop response" })).toBeEnabled(),
      );
      fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
      await waitFor(() => expect(bridgeMock.interruptThread).toHaveBeenCalledTimes(2));
    });

    it("keeps normal sending for a typed prompt while delegated work is live", async () => {
      seedLiveDelegatedAgent(guiThread.id);
      const { onSubmitInput } = renderComposer();

      typeComposerText(screen.getByRole("textbox"), "ship the fix");
      expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
      const send = screen.getByRole("button", { name: "send" });
      expect(send).not.toBeDisabled();
      fireEvent.click(send);

      await waitFor(() =>
        expect(onSubmitInput).toHaveBeenCalledWith("ship the fix", [
          { kind: "text", content: "ship the fix" },
        ]),
      );
    });

    it("keeps Stop for a settled turn with live provider background tasks", () => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          [guiThread.id]: [{ taskId: "server", kind: "command", description: "pnpm dev" }],
        },
      });
      renderComposer();

      fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
      expect(bridgeMock.interruptThread).toHaveBeenCalledWith({ threadId: guiThread.id });
    });

    it("still offers Stop after the user dismissed the live agent dock row", () => {
      seedLiveDelegatedAgent(guiThread.id);
      useThreadSubAgentDockStore.setState({
        dismissedByThread: { [guiThread.id]: { [liveItemId]: true } },
      });
      try {
        renderComposer();
        expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      } finally {
        useThreadSubAgentDockStore.setState({ dismissedByThread: {} });
      }
    });

    it("does not offer Stop for a settled turn with no live work", () => {
      useThreadBackgroundTasksDockStore.setState({
        finishedByThread: {
          [guiThread.id]: [
            {
              id: "done-1:100",
              taskId: "done-1",
              kind: "command",
              description: "Finished build",
              startedAt: 100,
              finishedAt: 200,
              status: "completed",
            },
          ],
        },
      });
      renderComposer();
      expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
      expect(document.querySelector('[data-dock-bubble="backgroundTasks"]')).toBeNull();
    });

    it("ignores completed workflow and agent rows left behind by a finished run", () => {
      useAppStore.setState({
        runtimeItemIdsByThread: { [guiThread.id]: ["workflow-done", "agent-done"] },
        runtimeItemsByIdByThread: {
          [guiThread.id]: {
            "workflow-done": {
              id: "workflow-done",
              type: "tool_call",
              state: "completed",
              observedLive: true,
              payload: { name: "Workflow", status: "running" },
              streams: {},
            },
            "agent-done": {
              id: "agent-done",
              type: "tool_call",
              state: "completed",
              payload: { name: "spawnAgent", status: "running", isSubAgent: true },
              streams: {},
            },
          },
        },
        runtimeStructuralVersionByThread: { [guiThread.id]: 1 },
      });
      renderComposer();
      expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
    });

    it("does not offer settled-foreground Stop for terminal, inactive, or error rows", () => {
      seedLiveDelegatedAgent(guiThread.id);
      seedLiveDelegatedAgent(terminalThread.id);
      // Both rows must still carry their live evidence; replacing the maps on
      // the second seed would leave the inactive/error guard untested.
      expect(useAppStore.getState().runtimeItemIdsByThread[guiThread.id]).toEqual([liveItemId]);
      expect(useAppStore.getState().runtimeItemIdsByThread[terminalThread.id]).toEqual([
        liveItemId,
      ]);
      bridgeMock.isRemoteSession.mockReturnValue(true);
      const { rerender } = renderComposer({
        thread: { ...terminalThread, status: "idle", attention: "none" },
        agentStatus: claudeTerminalStatus,
      });
      expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();

      for (const status of ["inactive", "error"] as const) {
        rerender(
          composerElement({
            thread: { ...guiThread, status, attention: status === "error" ? "error" : "none" },
          }),
        );
        expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
      }
    });

    it.each(["right", "composer", "compact"] as const)(
      "polls live workflows, drops active bubble on completion, and auto-dismisses (%s)",
      async (mode) => {
        const workflowItemId = `wf-live-tracker-${mode}`;
        const previousWorkflowRuns = useWorkflowRunStore.getState().byItemId;
        const previousWindowKind = bridgeMock.windowKind;
        useThreadSubAgentDockStore.getState().reset(guiThread.id);
        useThreadLiveWorkflowStore.setState({ liveThreadIds: new Set() });
        bridgeMock.workflowGetRun.mockReset();

        if (mode === "composer") bridgeMock.windowKind = "thread";
        setCompactLayout(mode === "compact");

        let resolveRun: ((value: { run: WorkflowRun }) => void) | null = null;
        bridgeMock.workflowGetRun.mockImplementationOnce(
          () =>
            new Promise<{ run: WorkflowRun }>((resolve) => {
              resolveRun = resolve;
            }),
        );

        useAppStore.setState({
          runtimeOpenTurnByThread: { [guiThread.id]: false },
          runtimeItemIdsByThread: { [guiThread.id]: [workflowItemId] },
          runtimeItemsByIdByThread: {
            [guiThread.id]: {
              [workflowItemId]: {
                id: workflowItemId,
                type: "tool_call",
                state: "completed",
                observedLive: true,
                payload: {
                  name: "Workflow",
                  status: "success",
                  workflow: {
                    summary: "Track live workflow",
                    runId: workflowItemId,
                    transcriptDir: `/session/subagents/workflows/${workflowItemId}`,
                  },
                },
                streams: {},
              },
            },
          },
          runtimeStructuralVersionByThread: { [guiThread.id]: 1 },
        });

        try {
          const { unmount } = renderComposer();
          await waitFor(() => expect(bridgeMock.workflowGetRun).toHaveBeenCalledTimes(1));

          // While manifest poll is in flight, Stop response is available (and agents bubble in right mode).
          expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
          const bubble = screen.queryByRole("button", { name: /^(Show|Hide) Agents$/ });
          expect(bubble?.textContent).toBe(mode === "right" ? "1" : undefined);

          // Leave setImmediate live so a pending IndexedDB open survives clock teardown.
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          await act(async () => {
            resolveRun?.({
              run: {
                runId: workflowItemId,
                status: "completed",
                phases: [],
                unphasedAgents: [],
                agentCount: 1,
              },
            });
            await Promise.resolve();
          });

          // Terminal manifest clears Stop and removes the agents bubble immediately, before 1.5s dismiss.
          expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
          expect(screen.queryByRole("button", { name: /^(Show|Hide) Agents$/ })).toBeNull();
          expect(
            useThreadSubAgentDockStore.getState().dismissedByThread[guiThread.id]?.[workflowItemId],
          ).toBeUndefined();

          // ThreadLiveWorkflowTracker stays mounted in all 3 modes (even when composer dock unmounts)
          // and fires auto-dismiss at 1500ms.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
          });
          expect(
            useThreadSubAgentDockStore.getState().dismissedByThread[guiThread.id]?.[workflowItemId],
          ).toBe(true);
          unmount();
        } finally {
          vi.useRealTimers();
          bridgeMock.windowKind = previousWindowKind;
          bridgeMock.workflowGetRun.mockResolvedValue({ run: null });
          useWorkflowRunStore.setState({ byItemId: previousWorkflowRuns });
          useThreadLiveWorkflowStore.setState({ liveThreadIds: new Set() });
          useThreadSubAgentDockStore.setState({ dismissedByThread: {} });
          resetAdaptiveLayoutForTest();
        }
      },
    );
  });

  it.each(["different thread", "return to the same thread", "next turn"] as const)(
    "keeps the newer GUI Stop pending after an old failure: %s",
    async (scenario) => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let rejectOld!: (error: Error) => void;
      bridgeMock.interruptThread
        .mockImplementationOnce(
          () =>
            new Promise<void>((_, reject) => {
              rejectOld = reject;
            }),
        )
        .mockImplementationOnce(() => new Promise<void>(() => {}));
      const first = {
        ...guiThread,
        id: "stop-owner-a",
        status: "working",
        attention: "working",
      } as Thread;
      const second = { ...first, id: "stop-owner-b" };
      try {
        const { rerender } = renderComposer({ thread: first });
        fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
        expect(bridgeMock.interruptThread).toHaveBeenCalledTimes(1);
        if (scenario === "next turn") {
          rerender(composerElement({ thread: { ...first, status: "idle", attention: "none" } }));
          rerender(composerElement({ thread: first }));
        } else {
          rerender(composerElement({ thread: second }));
          if (scenario === "return to the same thread")
            rerender(composerElement({ thread: first }));
        }
        fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
        expect(bridgeMock.interruptThread).toHaveBeenCalledTimes(2);
        await act(async () => {
          rejectOld(new Error("old interrupt failed"));
        });
        fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
        expect(bridgeMock.interruptThread).toHaveBeenCalledTimes(2);
        // The old error is still reported; it simply cannot release the new Stop.
        expect(toastDangerSpy).toHaveBeenCalledWith("old interrupt failed");
      } finally {
        consoleError.mockRestore();
      }
    },
  );

  it("captures a successful remote terminal interrupt", async () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    renderComposer({
      thread: {
        ...terminalThread,
        id: "thread-terminal-working",
        status: "working",
        attention: "working",
      },
      agentStatus: claudeTerminalStatus,
    });

    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));

    expect(bridgeMock.interruptThread).toHaveBeenCalledWith({
      threadId: "thread-terminal-working",
    });
    await waitFor(() => {
      expect(analytics.captureProductEvent).toHaveBeenCalledWith(
        "thread.interrupted",
        expect.objectContaining({ provider: "claude" }),
      );
    });
  });

  it("reports failed remote terminal interrupts instead of only logging them", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    bridgeMock.isRemoteSession.mockReturnValue(true);
    bridgeMock.interruptThread.mockRejectedValueOnce(new Error("interrupt failed"));
    renderComposer({
      thread: {
        ...terminalThread,
        id: "thread-terminal-working",
        status: "working",
        attention: "working",
      },
      agentStatus: claudeTerminalStatus,
    });

    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));

    await waitFor(() => {
      expect(toastDangerSpy).toHaveBeenCalledWith("interrupt failed");
    });
    expect(analytics.captureProductEvent).not.toHaveBeenCalledWith(
      "thread.interrupted",
      expect.anything(),
    );
    consoleError.mockRestore();
  });

  it("reports failed pending steer cancellation", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    bridgeMock.clearPendingSteer.mockRejectedValueOnce(new Error("cancel failed"));
    useAppStore.setState({
      pendingSteerByThreadId: {
        [guiThread.id]: {
          id: "pending-1",
          prompt: "Actually inspect the diff first",
          stagedAt: Date.now() - PENDING_STEER_VISIBILITY_DELAY_MS,
        },
      },
    });

    renderComposer({
      thread: { ...guiThread, status: "working", attention: "working" },
      agentStatus: codexGuiStatus,
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel pending steer" }));

    await waitFor(() => {
      expect(toastDangerSpy).toHaveBeenCalledWith("cancel failed");
    });
    expect(bridgeMock.clearPendingSteer).toHaveBeenCalledWith({ threadId: guiThread.id });
    consoleError.mockRestore();
  });

  it("keeps queued runtime approval requests actionable after resolving the first one", async () => {
    let resolveRequest: (() => void) | undefined;
    runtimeActions.resolveThreadServerRequest.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "r1",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: { summary: "Run first command" },
            receivedAt: new Date().toISOString(),
          },
          {
            requestId: "r2",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: { summary: "Run second command" },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    render(
      <ThreadComposerSection
        threadId={guiThread.id}
        fallbackThread={guiThread}
        agentStatus={codexGuiStatus}
        projectLocation={{
          kind: "windows",
          path: "C:\\repo",
        }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        onSubmitInput={async () => undefined}
        onTodoDockCollapsedChange={() => undefined}
      />,
    );

    expect(screen.getByText("Run first command")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));

    await waitFor(() => {
      expect(screen.getByText("Run second command")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();

    await act(async () => {
      resolveRequest?.();
      await Promise.resolve();
    });
  });

  it("routes plan file opens through the mobile workspace callback when provided", () => {
    const onOpenProjectRelativePath = vi.fn<(path: string, lineNumber?: number) => void>();
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: new Date().toISOString(),
        },
      ],
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "plan-approval",
            threadId: guiThread.id,
            requestType: "tool_user_input",
            payload: {
              summary: "Proposed plan",
              details: {
                toolName: "ExitPlanMode",
                input: {
                  planFilePath: "C:\\Users\\sdsle\\.claude\\plans\\plan.md",
                },
              },
              options: [
                { optionId: "deny", label: "No, keep planning" },
                { optionId: "default", label: "Yes, and manually approve edits" },
              ],
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    renderComposer({ onOpenProjectRelativePath });

    fireEvent.click(screen.getByRole("button", { name: "Open plan" }));

    expect(onOpenProjectRelativePath).toHaveBeenCalledWith(
      "C:\\Users\\sdsle\\.claude\\plans\\plan.md",
    );
  });

  it("renders multi-question user input forms with answer options instead of approval fallback buttons", async () => {
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "claude-question-1",
            threadId: guiThread.id,
            requestType: "tool_user_input",
            payload: {
              summary: "Which split scope should I execute?",
              details: {
                userInputForm: {
                  questions: [
                    {
                      question: "Which split scope should I execute?",
                      header: "Scope",
                      options: [
                        {
                          optionId: "Scope A: minimal",
                          label: "Scope A: minimal",
                          description: "Add the runtime package only.",
                        },
                        {
                          optionId: "Scope B: app-only",
                          label: "Scope B: app-only",
                          description: "Move desktop app source only.",
                        },
                      ],
                    },
                    {
                      question: "Should I run validation after each phase?",
                      header: "Validation cadence",
                      options: [
                        {
                          optionId: "After each phase",
                          label: "After each phase",
                          description: "Land in incremental chunks.",
                        },
                      ],
                    },
                  ],
                },
              },
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    render(
      <ThreadComposerSection
        threadId={guiThread.id}
        fallbackThread={guiThread}
        agentStatus={codexGuiStatus}
        projectLocation={{
          kind: "windows",
          path: "C:\\repo",
        }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        onSubmitInput={async () => undefined}
        onTodoDockCollapsedChange={() => undefined}
      />,
    );

    expect(screen.getByText("Scope A: minimal")).toBeInTheDocument();
    expect(screen.queryByText("After each phase")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Scope A: minimal"));
    expect(screen.getByText("After each phase")).toBeInTheDocument();
    fireEvent.click(screen.getByText("After each phase"));
    fireEvent.click(screen.getByRole("tab", { name: /Scope/ }));
    fireEvent.click(screen.getByText("Scope B: app-only"));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expect(runtimeActions.resolveThreadServerRequest).toHaveBeenCalledWith(guiThread.id, {
        requestId: "claude-question-1",
        method: "requestPermission",
        response: {
          answers: {
            "Which split scope should I execute?": "Scope B: app-only",
            "Should I run validation after each phase?": "After each phase",
          },
        },
        analytics: {
          outcome: "answered",
          requestType: "tool_user_input",
        },
      });
    });
  });

  it("keeps long permission details in a scrollable region so actions remain available", () => {
    const longCommand = Array.from({ length: 60 }, (_, index) => `patch line ${index + 1}`).join(
      "\n",
    );
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "approval-long",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: {
              // Providers put the command in the summary ("Bash: <script>").
              // That title has to scroll with the details, once, or it grows
              // the composer unboundedly.
              summary: `Bash: ${longCommand}`,
              details: {
                toolName: "Bash",
                displayName: "Bash",
                input: { command: longCommand },
                decisionReason: "Dangerous command",
              },
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    render(
      <ThreadComposerSection
        threadId={guiThread.id}
        fallbackThread={guiThread}
        agentStatus={codexGuiStatus}
        projectLocation={{
          kind: "windows",
          path: "C:\\repo",
        }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        onSubmitInput={async () => undefined}
        onTodoDockCollapsedChange={() => undefined}
      />,
    );

    const details = screen.getByRole("region", { name: "Request details" });
    expect(details).toHaveClass("overflow-y-auto");
    expect(details).toHaveClass("max-h-[min(12rem,35vh)]");
    expect(details).toHaveAttribute("tabindex", "0");
    const title = details.querySelector(".font-semibold");
    expect(title).toHaveTextContent("patch line 1");
    expect(title).toHaveTextContent("patch line 60");
    expect(details.textContent?.split("patch line 60").length).toBe(2);
    expect(details).toHaveTextContent("Dangerous command");
    expect(details).toHaveTextContent("Bash");
    const allow = screen.getByRole("button", { name: "Allow" });
    expect(details).toContainElement(allow);
    expect(allow).toHaveClass("button--tertiary");
    expect(screen.getByRole("button", { name: "Deny" })).toHaveClass("button--ghost");
  });

  it("pins short approval titles and keeps a command the summary does not repeat", () => {
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "approval-short",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: {
              summary: "Run command",
              details: { toolName: "Bash", input: { command: "ls" } },
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });
    const first = renderComposer();
    expect(screen.getByText("Run command").closest('[role="region"]')).toBeNull();
    expect(screen.getByText("ls").closest('[role="region"]')).not.toBeNull();
    first.unmount();

    const wrapped = "echo one\necho two";
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "approval-wrapped",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: {
              summary: wrapped,
              details: { toolName: "Bash", input: { command: "pwd" } },
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });
    const second = renderComposer();
    const wrappedRegion = screen.getByRole("region", { name: "Request details" });
    expect(wrappedRegion).toHaveTextContent("echo one");
    expect(wrappedRegion).toHaveTextContent("echo two");
    expect(wrappedRegion).toHaveTextContent("pwd");
    expect(screen.getByText(/echo one/).closest(".font-semibold")).not.toBeNull();
    second.unmount();

    const description = `${"Review this carefully before deciding. ".repeat(8)}Stop.`;
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "approval-description",
            threadId: guiThread.id,
            requestType: "command_execution_approval",
            payload: {
              summary: description,
              details: { toolName: "Bash", input: { command: "rm -rf ./build" } },
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });
    const third = renderComposer();
    const described = screen.getByRole("region", { name: "Request details" });
    expect(described).toHaveTextContent("Review this carefully");
    expect(described).toHaveTextContent("rm -rf ./build");
    third.unmount();

    const question = "Q".repeat(180);
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "approval-question",
            threadId: guiThread.id,
            requestType: "tool_user_input",
            payload: {
              summary: question,
              options: [
                { optionId: "yes", label: "Yes" },
                { optionId: "no", label: "No" },
              ],
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });
    renderComposer();
    expect(screen.getByText(question).closest('[role="region"]')).toBeNull();
  });

  it("submits Codex multi-question user input in Codex-native response shape", async () => {
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "codex-question-1",
            threadId: guiThread.id,
            requestType: "tool_user_input",
            payload: {
              summary: "Input requested",
              details: {
                codexUserInput: {
                  questions: [
                    {
                      id: "scope",
                      header: "Scope",
                      question: "Which scope?",
                      options: [{ label: "Scope A", description: "Minimal" }],
                    },
                    {
                      id: "validation",
                      header: "Validation",
                      question: "Which validation?",
                      options: [{ label: "After each phase", description: "Incremental" }],
                    },
                  ],
                },
              },
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    render(
      <ThreadComposerSection
        threadId={guiThread.id}
        fallbackThread={guiThread}
        agentStatus={codexGuiStatus}
        projectLocation={{
          kind: "windows",
          path: "C:\\repo",
        }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        onSubmitInput={async () => undefined}
        onTodoDockCollapsedChange={() => undefined}
      />,
    );

    fireEvent.click(screen.getByText("Scope A"));
    fireEvent.click(screen.getByText("After each phase"));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expect(runtimeActions.resolveThreadServerRequest).toHaveBeenCalledWith(guiThread.id, {
        requestId: "codex-question-1",
        method: "requestPermission",
        response: {
          answers: {
            scope: { answers: ["Scope A"] },
            validation: { answers: ["After each phase"] },
          },
        },
        analytics: {
          outcome: "answered",
          requestType: "tool_user_input",
        },
      });
    });
  });

  it("submits ACP elicitation forms in ACP response shape", async () => {
    useAppStore.setState({
      runtimeRequestsByThread: {
        [guiThread.id]: [
          {
            requestId: "acp-elicit-1",
            threadId: guiThread.id,
            requestType: "tool_user_input",
            payload: {
              summary: "Choose deployment scope",
              details: {
                acpElicitation: {
                  mode: "form",
                  message: "Choose deployment scope",
                  requestedSchema: {
                    type: "object",
                    required: ["scope"],
                    properties: {
                      scope: {
                        type: "string",
                        title: "Scope",
                        enum: ["Scope A", "Scope B"],
                      },
                      confirm: {
                        type: "boolean",
                        title: "Confirm",
                      },
                    },
                  },
                },
              },
            },
            receivedAt: new Date().toISOString(),
          },
        ],
      },
    });

    render(
      <ThreadComposerSection
        threadId={guiThread.id}
        fallbackThread={guiThread}
        agentStatus={codexGuiStatus}
        projectLocation={{
          kind: "windows",
          path: "C:\\repo",
        }}
        paneCount={1}
        terminalPaneRef={{ current: null }}
        todoDockCollapsed={false}
        docksPlacement="composer"
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        onSubmitInput={async () => undefined}
        onTodoDockCollapsedChange={() => undefined}
      />,
    );

    expect(screen.getByText("ACP agent · Choose deployment scope")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();

    const listbox = screen.getByRole("listbox", { name: "Scope" });
    fireEvent.click(within(listbox).getByRole("option", { name: "Scope B" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Confirm" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expect(runtimeActions.resolveThreadServerRequest).toHaveBeenCalledWith(guiThread.id, {
        requestId: "acp-elicit-1",
        method: "requestPermission",
        response: {
          action: "accept",
          content: {
            scope: "Scope B",
            confirm: true,
          },
        },
        analytics: {
          outcome: "answered",
          requestType: "tool_user_input",
        },
      });
    });
  });
});
